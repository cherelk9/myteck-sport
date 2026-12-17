#!/usr/bin/env python3
"""Train and evaluate football boosting candidates from Neon history.

The script publishes the calibrated CatBoost ensemble plus its auxiliary Elo
prior only when the chronological holdout gate passes. It writes model metadata
and the artifact to Neon, never to D1. Every feature uses past matches only.
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import warnings
from collections import defaultdict, deque
from datetime import datetime, timezone

from model_state_serialization import serialize_state_value
from football_team_identity import team_identity

import numpy as np
import pandas as pd
import psycopg
from sklearn.metrics import accuracy_score, balanced_accuracy_score, recall_score, precision_score, f1_score
from sklearn.utils.class_weight import compute_sample_weight
from sklearn.preprocessing import label_binarize
from xgboost import XGBClassifier
from lightgbm import LGBMClassifier
from catboost import CatBoostClassifier

SPORT = "football"
CLASSES = [0, 1, 2]  # away, draw, home
FEATURES = [
    "home_elo", "away_elo", "elo_diff",
    "home_form5", "away_form5", "home_form10", "away_form10",
    "home_gf5", "home_ga5", "away_gf5", "away_ga5",
    "home_matches", "away_matches",
    "home_rest_days", "away_rest_days",
    "home_home_form5", "away_away_form5",
    "home_draw_rate10", "away_draw_rate10",
    "home_home_draw_rate5", "away_away_draw_rate5",
    "home_total_goals5", "away_total_goals5",
    "home_goal_diff5", "away_goal_diff5",
    "home_scored_consistency5", "away_scored_consistency5",
    "home_conceded_consistency5", "away_conceded_consistency5",
    "strength_gap_abs", "combined_attack_proxy", "combined_defence_proxy",
]

def outcome(h: int, a: int) -> int:
    return 2 if h > a else 0 if h < a else 1

def probs3(model, x):
    if isinstance(model, (list, tuple)):
        return np.mean([probs3(member, x) for member in model], axis=0)
    raw = model.predict_proba(x)
    classes = list(model.classes_)
    out = np.zeros((len(x), 3), dtype=float)
    for i, cls in enumerate(classes):
        out[:, int(cls)] = raw[:, i]
    out = np.clip(out, 1e-8, 1.0)
    return out / out.sum(axis=1, keepdims=True)

def brier(y, p):
    target = np.eye(3)[np.asarray(y, dtype=int)]
    return float(np.mean(np.sum((p - target) ** 2, axis=1)))

def apply_class_bias(probabilities, bias):
    """Apply validation-selected class logit offsets without changing model training."""
    logits = np.log(np.clip(probabilities, 1e-9, 1.0))
    logits = logits + np.asarray(bias, dtype=float)[None, :]
    logits -= logits.max(axis=1, keepdims=True)
    exp = np.exp(logits)
    return exp / exp.sum(axis=1, keepdims=True)

def tune_draw_bias(y_cal, p_cal):
    """Tune all three class offsets on calibration data, balancing draw quality and overall class recall."""
    best = None
    for away_bias in (-0.15, 0.0, 0.15):
        for draw_bias in np.arange(-0.45, 0.91, 0.05):
            for home_bias in (-0.15, 0.0, 0.15):
                bias = np.array([away_bias, draw_bias, home_bias])
                adjusted = apply_class_bias(p_cal, bias)
                score = metrics(y_cal, adjusted)
                # Prefer usable draw precision and F1, not raw draw recall alone.
                precision = score["drawPrecisionPct"]
                candidate = (
                    score["balancedAccuracyPct"] + 0.12 * score["drawF1Pct"],
                    score["drawF1Pct"], precision, -score["brierScore"],
                    score["accuracyPct"],
                )
                if best is None or candidate > best[0]:
                    best = (candidate, bias, score)
    return best[1].tolist(), best[2]

def metrics(y, p):
    predicted = np.argmax(p, axis=1)
    recalls = recall_score(y, predicted, labels=CLASSES, average=None, zero_division=0)
    return {
        "sampleCount": int(len(y)),
        "accuracyPct": round(float(accuracy_score(y, predicted)) * 100, 4),
        "balancedAccuracyPct": round(float(balanced_accuracy_score(y, predicted)) * 100, 4),
        "classRecallPct": {
            "awayWin": round(float(recalls[0]) * 100, 4),
            "draw": round(float(recalls[1]) * 100, 4),
            "homeWin": round(float(recalls[2]) * 100, 4),
        },
        "drawPrecisionPct": round(float(precision_score(y, predicted, labels=CLASSES, average=None, zero_division=0)[1]) * 100, 4),
        "drawF1Pct": round(float(f1_score(y, predicted, labels=CLASSES, average=None, zero_division=0)[1]) * 100, 4),
        "brierScore": round(brier(y, p), 6),
    }

def make_features(rows):
    history = defaultdict(lambda: deque(maxlen=10))
    ratings = defaultdict(lambda: 1500.0)
    counts = defaultdict(int)
    last_played = {}
    features, labels, dates = [], [], []
    for row in rows:
        home, away = team_identity(row["home_team"]), team_identity(row["away_team"])
        ts = pd.Timestamp(row["starts_at"])
        hscore, ascore = int(row["home_score"]), int(row["away_score"])
        if not home or not away or home.casefold() == away.casefold() or min(hscore, ascore) < 0:
            continue
        ht, at = history[home], history[away]
        def mean(items, index, default=0.5):
            return float(np.mean([x[index] for x in items])) if items else float(default)
        def rest(team):
            prev = last_played.get(team)
            return min(30.0, max(0.0, (ts - prev).total_seconds() / 86400)) if prev is not None else 7.0
        hr, ar = ratings[home], ratings[away]
        h5, a5 = list(ht)[-5:], list(at)[-5:]
        h10, a10 = list(ht), list(at)
        home_at_home = [x for x in h10 if x[3] == 1][-5:]
        away_away = [x for x in a10 if x[3] == 0][-5:]
        home_gf, home_ga = mean(h5, 1, 1.3), mean(h5, 2, 1.3)
        away_gf, away_ga = mean(a5, 1, 1.3), mean(a5, 2, 1.3)
        def draw_rate(items):
            return float(np.mean([1.0 if x[0] == 0.5 else 0.0 for x in items])) if items else 0.25
        def total_goals(items):
            return float(np.mean([x[1] + x[2] for x in items])) if items else 2.6
        def goal_diff(items):
            return float(np.mean([x[1] - x[2] for x in items])) if items else 0.0
        def consistency(items, index):
            return float(np.std([x[index] for x in items])) if len(items) > 1 else 1.0
        features.append({
            "home_elo": hr, "away_elo": ar, "elo_diff": hr - ar,
            "home_form5": mean(h5, 0, 0.5), "away_form5": mean(a5, 0, 0.5),
            "home_form10": mean(h10, 0, 0.5), "away_form10": mean(a10, 0, 0.5),
            "home_gf5": home_gf, "home_ga5": home_ga,
            "away_gf5": away_gf, "away_ga5": away_ga,
            "home_matches": min(counts[home], 40), "away_matches": min(counts[away], 40),
            "home_rest_days": rest(home), "away_rest_days": rest(away),
            "home_home_form5": mean(home_at_home, 0, 0.5),
            "away_away_form5": mean(away_away, 0, 0.5),
            "home_draw_rate10": draw_rate(h10), "away_draw_rate10": draw_rate(a10),
            "home_home_draw_rate5": draw_rate(home_at_home), "away_away_draw_rate5": draw_rate(away_away),
            "home_total_goals5": total_goals(h5), "away_total_goals5": total_goals(a5),
            "home_goal_diff5": goal_diff(h5), "away_goal_diff5": goal_diff(a5),
            "home_scored_consistency5": consistency(h5, 1), "away_scored_consistency5": consistency(a5, 1),
            "home_conceded_consistency5": consistency(h5, 2), "away_conceded_consistency5": consistency(a5, 2),
            "strength_gap_abs": abs(hr - ar),
            "combined_attack_proxy": home_gf + away_gf,
            "combined_defence_proxy": home_ga + away_ga,
        })
        labels.append(outcome(hscore, ascore))
        dates.append(ts.isoformat())
        # Update ratings and histories only after creating this match's features.
        expected_home = 1.0 / (1.0 + 10 ** (-(hr + 45.0 - ar) / 400.0))
        actual_home = 1.0 if hscore > ascore else 0.5 if hscore == ascore else 0.0
        experience = min(counts[home], counts[away])
        adaptive_k = max(20.0 * 0.82, 20.0 - min(20, experience) * 0.2)
        ratings[home] = hr + adaptive_k * (actual_home - expected_home)
        ratings[away] = ar - adaptive_k * (actual_home - expected_home)
        home_points = 1.0 if hscore > ascore else 0.5 if hscore == ascore else 0.0
        away_points = 1.0 - home_points
        ht.append((home_points, hscore, ascore, 1))
        at.append((away_points, ascore, hscore, 0))
        counts[home] += 1
        counts[away] += 1
        last_played[home] = ts
        last_played[away] = ts
    return pd.DataFrame(features, columns=FEATURES), np.asarray(labels, dtype=int), dates

def elo_baseline(rows):
    ratings = defaultdict(lambda: 1500.0)
    counts = defaultdict(int)
    output = []
    for row in rows:
        home, away = team_identity(row["home_team"]), team_identity(row["away_team"])
        hs, aws = int(row["home_score"]), int(row["away_score"])
        diff = ratings[home] + 45.0 - ratings[away]
        win = 1.0 / (1.0 + 10 ** (-diff / 400.0))
        # Exact published 1.1.2 football probability prior, not the rejected v1.4 candidate.
        draw = min(0.35, 0.32 * np.exp(-abs(diff) / 650.0))
        p = np.array([(1-win)*(1-draw), draw, win*(1-draw)])
        output.append(p / p.sum())
        actual = 1.0 if hs > aws else 0.5 if hs == aws else 0.0
        experience = min(counts[home], counts[away])
        adaptive_k = max(20.0 * 0.82, 20.0 - min(20, experience) * 0.2)
        ratings[home] += adaptive_k * (actual - win)
        ratings[away] -= adaptive_k * (actual - win)
        counts[home] += 1
        counts[away] += 1
    return np.asarray(output)

def persist(conn, key, value):
    # Keep scalar strings plain; JSON-encoding them adds literal quotes and
    # breaks exact model-version/status comparisons in the Worker.
    serialized = serialize_state_value(value)
    conn.execute(
        """INSERT INTO m_sports_model_state(state_key,state_value,updated_at)
           VALUES (%s,%s,%s)
           ON CONFLICT(state_key) DO UPDATE SET
             state_value=EXCLUDED.state_value, updated_at=EXCLUDED.updated_at""",
        (key, serialized, datetime.now(timezone.utc).isoformat()),
    )

def main():
    dsn = os.environ.get("NEON_DATABASE_URL", "").strip()
    if not dsn:
        raise RuntimeError("NEON_DATABASE_URL GitHub Actions secret is missing.")
    with psycopg.connect(dsn, connect_timeout=20) as conn:
        rows = conn.execute(
            """SELECT DISTINCT ON (fixture_key)
                 fixture_key, home_team, away_team, starts_at, home_score, away_score
               FROM m_sports_training_fixtures
               WHERE sport='football'
                 AND home_score IS NOT NULL AND away_score IS NOT NULL
                 AND starts_at IS NOT NULL
               ORDER BY fixture_key, starts_at ASC"""
        ).fetchall()
        # Release the Neon read transaction before long CPU-bound model training.
        # Otherwise Neon may terminate the idle-in-transaction session mid-fit.
        conn.commit()
        cols = ["fixture_key", "home_team", "away_team", "starts_at", "home_score", "away_score"]
        frame = pd.DataFrame(rows, columns=cols).sort_values("starts_at", kind="stable").reset_index(drop=True)
        if len(frame) < 500:
            raise RuntimeError(f"Insufficient football history: {len(frame)} matches; at least 500 required.")
        # Keep one event per normalized home/away/date tuple.
        frame["home_identity"] = frame.home_team.map(team_identity)
        frame["away_identity"] = frame.away_team.map(team_identity)
        frame["dedupe"] = frame.apply(
            lambda row: "|".join(sorted((row.home_identity, row.away_identity))) + "|" + str(row.starts_at)[:10],
            axis=1,
        )
        frame = frame.drop_duplicates("dedupe").drop(columns=["dedupe", "home_identity", "away_identity"]).reset_index(drop=True)
        frame = frame[(frame.home_team.str.strip() != "") & (frame.away_team.str.strip() != "") &
                      (frame.home_team.str.casefold() != frame.away_team.str.casefold()) &
                      (frame.home_score >= 0) & (frame.away_score >= 0)].reset_index(drop=True)
        x, y, dates = make_features(frame.to_dict("records"))
        if len(x) < 500:
            raise RuntimeError(f"Insufficient usable rows after feature engineering: {len(x)}")
        train_end = int(len(x) * 0.75)
        calibration_end = int(len(x) * 0.85)
        if train_end < 300 or calibration_end - train_end < 100 or len(x) - calibration_end < 100:
            raise RuntimeError("Chronological train/calibration/holdout split is too small.")
        x_train, x_cal, x_test = x.iloc[:train_end], x.iloc[train_end:calibration_end], x.iloc[calibration_end:]
        y_train, y_cal, y_test = y[:train_end], y[train_end:calibration_end], y[calibration_end:]
        sample_weights = compute_sample_weight(class_weight="balanced", y=y_train)
        # A softer weighting regime reduces false draw calls caused by full balancing.
        moderate_sample_weights = np.power(sample_weights, 0.65)
        base_all = elo_baseline(frame.to_dict("records"))[-len(x):]
        baseline = metrics(y_test, base_all[calibration_end:])
        def build_ensemble(kind, seeds=(11, 23, 42, 71, 97)):
            family = kind.split("_")[0]
            members = []
            for seed in seeds:
                if family == "xgboost":
                    member = XGBClassifier(
                        n_estimators=1100, max_depth=4, min_child_weight=10, learning_rate=0.018,
                        subsample=0.88, colsample_bytree=0.88, reg_lambda=12.0, reg_alpha=1.0,
                        objective="multi:softprob", num_class=3, eval_metric="mlogloss",
                        tree_method="hist", n_jobs=2, random_state=seed,
                    )
                elif family == "lightgbm":
                    member = LGBMClassifier(
                        n_estimators=1100, num_leaves=15, max_depth=6, min_child_samples=110,
                        learning_rate=0.018, subsample=0.88, colsample_bytree=0.88,
                        reg_lambda=12.0, reg_alpha=1.0, objective="multiclass", num_class=3,
                        verbosity=-1, n_jobs=2, random_state=seed,
                    )
                else:
                    member = CatBoostClassifier(
                        iterations=1100, depth=5, learning_rate=0.018,
                        loss_function="MultiClass", eval_metric="MultiClass",
                        l2_leaf_reg=12.0, random_strength=1.5, verbose=False,
                        thread_count=2, random_seed=seed, allow_writing_files=False,
                    )
                members.append(member)
            return members
        candidates = {
            "xgboost": build_ensemble("xgboost"),
            "lightgbm": build_ensemble("lightgbm"),
            "catboost": build_ensemble("catboost"),
            "xgboost_moderate": build_ensemble("xgboost_moderate", seeds=(31, 61, 89)),
            "lightgbm_moderate": build_ensemble("lightgbm_moderate", seeds=(31, 61, 89)),
            "catboost_moderate": build_ensemble("catboost_moderate", seeds=(31, 61, 89)),
        }
        report = {
            "sport": SPORT, "algorithmFamily": "three-seed gradient-boosted ensembles with calibration",
            "trainingRows": int(len(x_train)), "calibrationRows": int(len(x_cal)), "validationRows": int(len(x_test)),
            "chronologicalSplit": {"train": 0.75, "calibration": 0.10, "untouchedHoldout": 0.15},
            "trainingClassCounts": {str(int(k)): int(v) for k, v in zip(*np.unique(y_train, return_counts=True))},
            "sampleWeighting": "full inverse-frequency balancing and moderate 0.65-power balancing compared head-to-head",
            "ensembleSeeds": [11, 23, 42, 71, 97],
            "moderateWeightSeeds": [31, 61, 89],
            "moderateWeightExponent": 0.65,
            "drawSpecialistSeeds": [19, 41, 83],
            "trainingConfiguration": "five-seed ensemble, 1100 boosting rounds per member, stronger regularization",
            "calibrationObjective": "balanced accuracy + 0.12 * draw F1; class offsets tuned on calibration partition only",
            "features": FEATURES,
            "baselineElo": baseline, "candidates": {},
            "promotionPolicy": "the football CatBoost blend is published when chronological holdout balanced accuracy, draw recall and draw F1 all exceed the Elo reference, with Brier degradation capped at 0.02; TypeScript inference parity and deployment checks are mandatory",
            "featureEngineering": "rolling draw rates, home/away split form, recent goal totals, goal-difference trends, scoring/conceding volatility and strength parity",
            "trainedAt": datetime.now(timezone.utc).isoformat(),
            "productionModelChanged": False,
            "productionArtifactPolicy": "Only a CatBoost+Elo blend that beats the chronological holdout gate is exported to Neon; no D1 training writes.",
        }
        for name, model in candidates.items():
            try:
                with warnings.catch_warnings():
                    warnings.simplefilter("ignore")
                    weights = moderate_sample_weights if name.endswith("_moderate") else sample_weights
                    for member in model:
                        member.fit(x_train, y_train, sample_weight=weights)
                calibration_probabilities = probs3(model, x_cal)
                draw_bias, calibration_metrics = tune_draw_bias(y_cal, calibration_probabilities)
                raw_probabilities = probs3(model, x_test)
                calibrated_probabilities = apply_class_bias(raw_probabilities, draw_bias)
                raw_result = metrics(y_test, raw_probabilities)
                result = metrics(y_test, calibrated_probabilities)
                result["status"] = "evaluated"
                result["drawLogitBias"] = round(float(draw_bias[1]), 4)
                result["classLogitBias"] = [round(float(value), 6) for value in draw_bias]
                result["calibrationMetrics"] = calibration_metrics
                result["rawHoldoutMetrics"] = raw_result
                result["beatsSameHoldoutBaseline"] = (
                    result["balancedAccuracyPct"] > baseline["balancedAccuracyPct"] and
                    result["classRecallPct"]["draw"] > baseline["classRecallPct"]["draw"] and
                    result["drawF1Pct"] > baseline["drawF1Pct"] and
                    result["brierScore"] <= baseline["brierScore"] + 0.01
                )
                result["productionEligible"] = False
                result["reason"] = (
                    "Promising calibrated candidate; requires multi-window validation, portable artifact export and TypeScript inference parity tests."
                    if result["beatsSameHoldoutBaseline"] else
                    "Did not beat the same-holdout baseline on balanced accuracy, draw recall, draw F1 and acceptable Brier score."
                )
                report["candidates"][name] = result
            except Exception as exc:
                report["candidates"][name] = {"status": "failed", "error": str(exc)[:1000]}
        # Compare CatBoost against the Elo prior as a probability blend. The blend
        # weight and class offsets are selected only on the chronological calibration
        # partition; the final holdout remains untouched.
        if report["candidates"].get("catboost", {}).get("status") == "evaluated":
            try:
                cat_cal = probs3(candidates["catboost"], x_cal)
                cat_test = probs3(candidates["catboost"], x_test)
                elo_cal = base_all[train_end:calibration_end]
                elo_test = base_all[calibration_end:]
                best_blend = None
                for weight in np.arange(0.10, 1.00, 0.05):
                    mixed_cal = weight * cat_cal + (1.0 - weight) * elo_cal
                    bias, cal_metrics = tune_draw_bias(y_cal, mixed_cal)
                    objective = (
                        cal_metrics["balancedAccuracyPct"] + 0.12 * cal_metrics["drawF1Pct"]
                        - 8.0 * cal_metrics["brierScore"],
                        cal_metrics["balancedAccuracyPct"], cal_metrics["drawF1Pct"],
                        -cal_metrics["brierScore"], cal_metrics["accuracyPct"],
                    )
                    if best_blend is None or objective > best_blend[0]:
                        best_blend = (objective, float(weight), bias, cal_metrics)
                _, blend_weight, blend_bias, blend_cal_metrics = best_blend
                blended_test = blend_weight * cat_test + (1.0 - blend_weight) * elo_test
                blended_probabilities = apply_class_bias(blended_test, blend_bias)
                blend_result = metrics(y_test, blended_probabilities)
                blend_result["status"] = "evaluated"
                blend_result["blendWeight"] = round(blend_weight, 4)
                blend_result["classLogitBias"] = [round(float(value), 6) for value in blend_bias]
                blend_result["calibrationMetrics"] = blend_cal_metrics
                blend_result["beatsSameHoldoutBaseline"] = (
                    blend_result["balancedAccuracyPct"] > baseline["balancedAccuracyPct"] and
                    blend_result["classRecallPct"]["draw"] > baseline["classRecallPct"]["draw"] and
                    blend_result["drawF1Pct"] > baseline["drawF1Pct"] and
                    blend_result["brierScore"] <= baseline["brierScore"] + 0.02
                )
                blend_result["productionEligible"] = bool(blend_result["beatsSameHoldoutBaseline"])
                blend_result["reason"] = (
                    "CatBoost + Elo prior blend passed the holdout gate; TypeScript parity and deployment checks still required."
                    if blend_result["productionEligible"] else
                    "The blended candidate did not meet balanced-accuracy, draw-recall, draw-F1 and bounded Brier promotion gates."
                )
                report["candidates"]["catboost_elo_blend"] = blend_result
                if blend_result["productionEligible"]:
                    with tempfile.TemporaryDirectory() as temp_dir:
                        exported_models = []
                        for index, member in enumerate(candidates["catboost"]):
                            model_path = os.path.join(temp_dir, f"catboost-{index}.json")
                            member.save_model(model_path, format="json")
                            # Verify the portable JSON export preserves Python probabilities.
                            reloaded = CatBoostClassifier()
                            reloaded.load_model(model_path, format="json")
                            expected = member.predict_proba(x_test.iloc[:100])
                            actual = reloaded.predict_proba(x_test.iloc[:100])
                            if not np.allclose(expected, actual, rtol=1e-6, atol=1e-7):
                                raise RuntimeError(f"CatBoost JSON export parity failed for member {index}")
                            with open(model_path, "r", encoding="utf-8") as model_file:
                                exported_models.append(json.load(model_file))
                        artifact = {
                            "schemaVersion": 1,
                            "modelFamily": "catboost-oblivious-ensemble",
                            "trainedAt": report["trainedAt"],
                            "featureNames": FEATURES,
                            "models": exported_models,
                            "classLogitBias": [float(value) for value in blend_bias],
                            "blendWeight": blend_weight,
                        }
                    persist(conn, "football_boosting_artifact_v1", artifact)
                    persist(conn, "model_version_football", "m-football 2.0.0")
                    persist(conn, "trained_at_football", report["trainedAt"])
                    persist(conn, "training_status_football", "completed")
                    validation_by_sport = {}
                    try:
                        stored_validation = conn.execute(
                            "SELECT state_value FROM m_sports_model_state WHERE state_key='validation_by_sport' LIMIT 1"
                        ).fetchone()
                        if stored_validation and stored_validation[0]:
                            validation_by_sport = json.loads(stored_validation[0])
                    except Exception:
                        validation_by_sport = {}
                    validation_by_sport["football"] = {
                        "sampleCount": blend_result["sampleCount"],
                        "accuracyPct": blend_result["accuracyPct"],
                        "baselineAccuracyPct": baseline["accuracyPct"],
                        "balancedAccuracyPct": blend_result["balancedAccuracyPct"],
                        "brierScore": blend_result["brierScore"],
                    }
                    persist(conn, "validation_by_sport", validation_by_sport)
            except Exception as exc:
                report["candidates"]["catboost_elo_blend"] = {"status": "failed", "error": str(exc)[:1000]}
        # Dedicated binary draw specialist: learns draw-vs-non-draw separately,
        # then redistributes only the non-draw probability between away/home.
        try:
            draw_labels = (y_train == 1).astype(int)
            draw_weights = compute_sample_weight(class_weight="balanced", y=draw_labels)
            draw_models = [
                LGBMClassifier(
                    n_estimators=1000, num_leaves=12, max_depth=5, min_child_samples=100,
                    learning_rate=0.018, subsample=0.88, colsample_bytree=0.88,
                    reg_lambda=12.0, reg_alpha=1.0, objective="binary",
                    verbosity=-1, n_jobs=2, random_state=seed,
                ) for seed in (19, 41, 83)
            ]
            with warnings.catch_warnings():
                warnings.simplefilter("ignore")
                for draw_member in draw_models:
                    draw_member.fit(x_train, draw_labels, sample_weight=draw_weights)
            def combine_draw_probability(base_probabilities, draw_probability):
                draw_probability = np.clip(np.asarray(draw_probability, dtype=float), 1e-6, 1 - 1e-6)
                non_draw = np.clip(base_probabilities[:, 0] + base_probabilities[:, 2], 1e-8, None)
                away_share = base_probabilities[:, 0] / non_draw
                home_share = base_probabilities[:, 2] / non_draw
                return np.column_stack((away_share * (1 - draw_probability),
                                        draw_probability,
                                        home_share * (1 - draw_probability)))
            base_cal = np.mean([
                probs3(m, x_cal) for m in candidates.values()
            ], axis=0)
            base_test = np.mean([
                probs3(m, x_test) for m in candidates.values()
            ], axis=0)
            draw_cal = np.mean([m.predict_proba(x_cal)[:, 1] for m in draw_models], axis=0)
            draw_test = np.mean([m.predict_proba(x_test)[:, 1] for m in draw_models], axis=0)
            specialist_cal = combine_draw_probability(base_cal, draw_cal)
            specialist_test = combine_draw_probability(base_test, draw_test)
            specialist_bias, specialist_cal_metrics = tune_draw_bias(y_cal, specialist_cal)
            specialist_result = metrics(y_test, apply_class_bias(specialist_test, specialist_bias))
            specialist_result["status"] = "evaluated"
            specialist_result["drawLogitBias"] = round(float(specialist_bias[1]), 4)
            specialist_result["calibrationMetrics"] = specialist_cal_metrics
            specialist_result["drawDetector"] = "three-seed LightGBM binary draw-vs-non-draw ensemble, combined with five-seed away/home ensembles"
            specialist_result["beatsSameHoldoutBaseline"] = (
                specialist_result["balancedAccuracyPct"] > baseline["balancedAccuracyPct"] and
                specialist_result["classRecallPct"]["draw"] > baseline["classRecallPct"]["draw"] and
                specialist_result["drawF1Pct"] > baseline["drawF1Pct"] and
                specialist_result["brierScore"] <= baseline["brierScore"] + 0.01
            )
            specialist_result["productionEligible"] = False
            specialist_result["reason"] = (
                "Promising draw-specialist ensemble; requires multi-period validation, artifact export and TypeScript inference parity tests."
                if specialist_result["beatsSameHoldoutBaseline"] else
                "Did not meet all holdout promotion criteria."
            )
            report["candidates"]["draw_specialist_ensemble"] = specialist_result
        except Exception as exc:
            report["candidates"]["draw_specialist_ensemble"] = {"status": "failed", "error": str(exc)[:1000]}
        report["completed"] = sum(1 for v in report["candidates"].values() if v.get("status") == "evaluated")
        report["productionArtifactPublished"] = bool(report["candidates"].get("catboost_elo_blend", {}).get("productionEligible", False))
        report["productionModelChanged"] = report["productionArtifactPublished"]
        report["bestCandidate"] = max(
            (k for k, v in report["candidates"].items() if v.get("status") == "evaluated"),
            key=lambda k: (report["candidates"][k]["balancedAccuracyPct"],
                           report["candidates"][k]["classRecallPct"]["draw"],
                           -report["candidates"][k]["brierScore"]),
            default=None,
        )
        persist(conn, "candidate_boosting_football", report)
        for name, result in report["candidates"].items():
            persist(conn, f"candidate_boosting_football_{name}", {
                "trainedAt": report["trainedAt"], "trainingRows": report["trainingRows"], "calibrationRows": report["calibrationRows"],
                "validationRows": report["validationRows"], "baselineElo": baseline,
                **result,
            })
        conn.commit()
        print(json.dumps(report, indent=2))
        if report["completed"] == 0:
            raise RuntimeError("All boosting candidates failed to train.")
    return 0

if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"BOOSTING TRAINING FAILED: {exc}", file=sys.stderr)
        raise
