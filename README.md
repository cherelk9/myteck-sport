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


## Boucle de retour d'expérience M Sports (Neon)

Les nouveaux pronostics produits par M Sports sont également copiés vers la table `ai_predictions` de Neon après leur enregistrement dans le flux existant. Lors des cycles d'entraînement Neon, les pronostics en attente sont rapprochés des rencontres terminées présentes dans `m_sports_training_fixtures`. Les résultats, scores, statut gagné/perdu, précision et score de Brier sont enregistrés dans Neon par discipline et par version M Sports. Les pronostics provenant d'autres moteurs ou anciennes versions ne sont pas mélangés aux métriques du modèle actif. Cette boucle est best-effort et ne bloque pas le service de pronostics si Neon est temporairement indisponible. Elle n'ajoute aucune lecture ni écriture D1.

### Modèle M Sports : Neon principal, D1 secours

- Les pronostics M Sports chargent en priorité les notes Elo publiées dans Neon.
- Si Neon est indisponible ou ne contient aucune note pour la discipline, le service revient aux notes historiques conservées dans D1.
- Le catalogue des rencontres, l'authentification et plusieurs fonctions applicatives continuent d'utiliser D1 ; cette évolution ne prétend donc pas supprimer toute dépendance à D1.
- L'historique d'entraînement, les notes, états, exécutions et pronostics existants ont été copiés vers Neon sans suppression dans D1.
- Après restauration de l'historique, le planificateur effectue un nouveau bootstrap d'entraînement Neon, puis poursuit son cycle automatique par discipline. Une promotion n'est acceptée que si les critères de validation indépendante sont satisfaits ; sinon les notes publiées restent préservées.

### Cotes bookmaker gratuites (OddsPapi)

Le fournisseur OddsPapi peut alimenter la route `/api/bookmaker-odds` avec des cotes pré-match réelles. Son offre gratuite annoncée comprend 250 requêtes par mois, sans carte bancaire. Les appels de calendrier et de cotes sont mis en cache pour limiter la consommation. Les cotes en direct ne sont pas incluses dans cette offre gratuite.

Configurer la clé uniquement comme secret Cloudflare, jamais dans le dépôt :

```bash
npx wrangler secret put ODDSPAPI_API_KEY
```

Créer la clé sur https://oddspapi.io/en/sign-up. Sans ce secret, le fournisseur reste désactivé et les autres sources déjà configurées continuent de fonctionner.
