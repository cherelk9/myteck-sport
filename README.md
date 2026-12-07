# MYTECK SPORT

Plateforme multisport indépendante : scores, calendriers, classements, statistiques et analyses par M SPORT.

## Offline-first
- Le PWA shell et ses fichiers de démarrage sont mis en cache par le service worker.
- Les informations sportives du jour sont enregistrées sur l'appareil dans IndexedDB.
- Chaque copie locale expire 48 heures après sa dernière synchronisation.
- Les entrées périmées sont nettoyées progressivement à l'ouverture et après chaque synchronisation.
- Les données d'aujourd'hui et d'hier sont consultables hors ligne si elles ont été synchronisées auparavant.
- Hors ligne, l'application affiche la dernière copie enregistrée avec son ancienneté. Aucun score n'est présenté comme live.

## Fournisseurs de données
- SportScore : flux de matchs récents/en direct pour football, basketball, cricket et tennis. Gratuit sans clé selon son offre développeur, environ 10 000 requêtes / 24 h / IP, attribution visible et lien dofollow requis.
- TheSportsDB : calendriers journaliers pour football, basketball, cricket, tennis, rugby, volleyball, handball, baseball et motorsport. Clé publique v1 123, avec limites propres à chaque endpoint et 30 requêtes/minute annoncées.
- Les réponses live sont mises en cache environ 60 secondes et les calendriers journaliers environ 30 minutes afin de préserver les quotas.
- La disponibilité, les ligues couvertes et la fraîcheur dépendent des fournisseurs. Un sport peut avoir un calendrier sans flux live.
- Aucune vidéo de match n'est diffusée sans autorisation explicite du détenteur des droits.

## Stack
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
