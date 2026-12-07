import { useEffect, useState } from "react";

type Sport = "Tous" | "Football" | "Basketball" | "Tennis";
const sports: Sport[] = ["Tous", "Football", "Basketball", "Tennis"];

const demos = [
  { sport: "Football", league: "Ligue des champions", home: "Paris SG", away: "Real Madrid", time: "20:45", state: "À venir" },
  { sport: "Football", league: "Premier League", home: "Arsenal", away: "Liverpool", time: "18:30", state: "À venir" },
  { sport: "Basketball", league: "NBA", home: "Boston Celtics", away: "New York Knicks", time: "01:00", state: "À venir" },
  { sport: "Tennis", league: "ATP · Simple", home: "Joueur A", away: "Joueur B", time: "Demain", state: "À venir" }
];

export default function App() {
  const [active, setActive] = useState<Sport>("Tous");
  const [health, setHealth] = useState("Vérification…");
  const matches = demos.filter((match) => active === "Tous" || match.sport === active);

  useEffect(() => {
    fetch("/api/health").then((r) => r.json()).then(() => setHealth("Services connectés"))
      .catch(() => setHealth("Mode aperçu"));
  }, []);

  return (
    <main className="shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="MYTECK SPORT accueil">
          <span className="brand-mark">M</span><span>MYTECK <b>SPORT</b></span>
        </a>
        <span className="status"><i /> {health}</span>
      </header>

      <section className="hero">
        <div className="eyebrow">LE SPORT, EN DIRECT ET EN PROFONDEUR</div>
        <h1>Toute l’intensité<br /><span>du sport.</span></h1>
        <p>Scores, statistiques et analyses intelligentes réunis dans une seule expérience.</p>
        <div className="hero-actions"><a href="#scores" className="primary">Explorer les rencontres <span>↗</span></a><span className="free-pill">Gratuit · Multisport</span></div>
        <div className="hero-orbit orbit-one" /><div className="hero-orbit orbit-two" />
      </section>

      <section className="section" id="scores">
        <div className="section-heading">
          <div><div className="eyebrow">CENTRE DE MATCHS</div><h2>Les rencontres</h2></div>
          <span className="demo-label">APERÇU — DONNÉES DE DÉMONSTRATION</span>
        </div>
        <nav className="filters" aria-label="Filtrer par sport">
          {sports.map((sport) => <button key={sport} className={active === sport ? "filter active" : "filter"} onClick={() => setActive(sport)}>{sport}</button>)}
        </nav>
        <div className="match-grid">
          {matches.map((match) => <article className="match-card" key={match.league + match.home}>
            <div className="match-meta"><span>{match.league}</span><span className="match-state">{match.state}</span></div>
            <div className="teams"><div><span className="team-badge">{match.home.slice(0, 1)}</span><b>{match.home}</b></div><span className="versus">VS</span><div><span className="team-badge">{match.away.slice(0, 1)}</span><b>{match.away}</b></div></div>
            <div className="match-footer"><span>{match.sport}</span><b>{match.time}</b></div>
          </article>)}
        </div>
      </section>

      <section className="insight">
        <div className="insight-icon">✳</div>
        <div><div className="eyebrow">L’INTELLIGENCE DU SPORT</div><h2>Découvrez M SPORT</h2><p>Un assistant d’analyse qui croisera forme, statistiques, confrontations et contexte pour expliquer ses estimations.</p></div>
        <span className="coming">BIENTÔT</span>
      </section>

      <footer><span>© {new Date().getFullYear()} MYTECK SPORT</span><span>Une plateforme indépendante · Données à venir</span></footer>
    </main>
  );
}