# MYTECK SPORT

Plateforme multisport indépendante : scores, calendriers, classements, statistiques et analyses par M SPORT.

## Offline-first
- Le PWA shell et ses fichiers de démarrage sont mis en cache par le service worker.
- Les informations sportives du jour sont enregistrées sur l'appareil dans IndexedDB.
- Chaque rencontre enregistrée expire 48 heures après sa première observation. Les actualisations des scores ne repoussent pas son expiration.
- Les entrées périmées sont nettoyées progressivement à l'ouverture et après chaque synchronisation.
- Les données d'aujourd'hui et d'hier sont consultables hors ligne si elles ont été synchronisées auparavant.
- Hors ligne, l'application affiche la dernière copie enregistrée avec son ancienneté. Aucun score n'est présenté comme live.

## Fournisseurs de données
- SportScore : flux de matchs récents/en direct pour football, basketball, cricket et tennis. Gratuit sans clé selon son offre développeur, environ 10 000 requêtes / 24 h / IP, attribution visible et lien dofollow requis.
- TheSportsDB : calendriers journaliers limités ici à football, basketball et rugby. Sa documentation indique une limite gratuite de 3 appels par jour sur l’endpoint Schedule Day ; chaque calendrier est donc mis en cache 24 heures. Nous ne dépassons pas volontairement ce quota. Les autres disciplines attendent des fournisseurs gratuits adaptés.
- Les réponses live SportScore sont mises en cache environ 60 secondes. Les trois calendriers TheSportsDB sont mis en cache 24 heures.
- La disponibilité, les ligues couvertes et la fraîcheur dépendent des fournisseurs. Un sport peut avoir un calendrier sans flux live.
- Aucune vidéo de match n'est diffusée sans autorisation explicite du détenteur des droits.

## Fonctionnalités de données en ligne\n- Classements disponibles pour les compétitions présélectionnées (Premier League, La Liga, Ligue des champions, NBA).\n- API à la demande prévue pour meilleurs buteurs, fiches équipes, fiches joueurs et détails de match.\n- Les statistiques détaillées ne sont pas annoncées comme disponibles hors ligne tant qu’elles n’ont pas été enregistrées localement.\n\n## Stack
- React + TypeScript + Vite.
- Cloudflare Workers + Static Assets.
- Cloudflare D1 et KV.
- IndexedDB locale sur l'appareil.
- GitHub Actions : cache npm, installation propre, vérification TypeScript, tests, build, puis déploiement uniquement après succès sur main.

## Développement
```bash
npm install
npm run dev
npm run check
npm test
npm run build
```

## Secrets
Les secrets de déploiement sont configurés uniquement dans GitHub Actions / Cloudflare, jamais dans le dépôt.
