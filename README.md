# MYTECK SPORT

Plateforme multisport dédiée aux scores, calendriers, statistiques, actualités et analyses des rencontres.

## Fonctionnalités

- Scores en direct et calendriers par discipline.
- Historique des résultats et comparaison des équipes.
- Statistiques, classements et actualités sportives.
- M Predictions : estimations statistiques et suivi des résultats.
- M Sports : moteur d'analyse et d'apprentissage sur les résultats historiques.
- M Hello : assistant sportif conversationnel.
- Notifications push et installation PWA.
- Consultation hors ligne des dernières données synchronisées.

## Données et fiabilité

Les données affichées dépendent de la disponibilité des compétitions et des informations vérifiées. Les résultats non confirmés ne sont pas présentés comme définitifs. Les estimations statistiques ne constituent pas des garanties de résultat ni des cotes de bookmaker.

Les rencontres récemment synchronisées peuvent rester consultables hors ligne pendant une durée limitée. Leur ancienneté est indiquée lorsqu'elles ne sont plus actualisées.

Les statistiques détaillées ne sont affichées que lorsqu'elles sont réellement disponibles pour la rencontre et la compétition concernées. Une information absente reste inconnue plutôt que d'être inventée.

## Architecture

- React, TypeScript et Vite.
- Cloudflare Workers pour les traitements serveur.
- Cloudflare D1 et KV pour les données et le cache.
- IndexedDB pour la consultation locale.
- Service Worker pour l'expérience PWA.
- GitHub Actions pour les contrôles, tests, compilation et déploiement.

Les secrets et identifiants privés sont configurés côté serveur et ne doivent jamais être ajoutés au dépôt.

## Développement

```bash
npm install
npm run dev
npm run check
npm test
npm run build
```

## Déploiement

Le déploiement de production est déclenché après validation des contrôles automatisés et application des migrations de base de données.
