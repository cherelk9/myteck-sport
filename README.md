# MYTECK SPORT

Plateforme multisport indépendante : scores, calendriers, classements, statistiques et analyses par M SPORT.

## Offline-first
- Le shell PWA et ses fichiers de démarrage sont mis en cache par le service worker.
- Les rencontres du jour sont enregistrées sur l'appareil dans IndexedDB.
- Chaque rencontre expire 48 heures après sa première observation. Les actualisations des scores ne repoussent pas son expiration.
- Les entrées périmées sont nettoyées progressivement à l'ouverture et pendant que l'application reste ouverte.
- Les données d'aujourd'hui et d'hier sont consultables hors ligne si elles ont été synchronisées auparavant.
- Hors ligne, l'application affiche la dernière copie enregistrée avec son ancienneté. Aucun score n'est présenté comme live.
- Les données locales ne dépendent pas d'une session de connexion. La suppression des données du navigateur ou leur éviction par iOS peut toutefois les effacer.

## Fournisseurs de données
- SportScore : flux de matchs récents/en direct pour football, basketball, cricket et tennis. Offre développeur gratuite sans clé annoncée, environ 10 000 requêtes / 24 h / IP, attribution visible et lien dofollow requis.
- TheSportsDB : calendrier de secours, réponse limitée par le fournisseur (jusqu'à 3 événements sur l'offre gratuite) et cache local. Son offre gratuite est destinée au développement et aux tests ; avant une ouverture publique ou commerciale, remplacer cette source ou obtenir une licence/autorisation adaptée.
- Les réponses live SportScore sont mises en cache environ 60 secondes.
- La disponibilité, les ligues couvertes et la fraîcheur dépendent des fournisseurs. Volleyball, handball, baseball et motorsport sont au catalogue, mais attendent encore une source de calendrier/score connectée.
- Aucune vidéo de match n'est diffusée sans autorisation explicite du détenteur des droits.

## Statistiques et M SPORT
- Classements pour les compétitions présélectionnées : Premier League, La Liga, Ligue des champions et NBA.
- Tableau des meilleurs buteurs pour les compétitions de football présélectionnées.
- API à la demande pour fiches équipes, fiches joueurs et détails de match.
- M SPORT utilise Cloudflare Workers AI (GLM-4.7-Flash) pour produire une analyse en français à partir des seules informations de la rencontre.
- Les données manquantes sont signalées ; l'assistant ne doit pas inventer de forme, statistiques ou probabilités et ne donne pas de conseils de pari.
- Les probabilités Bet Better sont des estimations du modèle et ses fair odds sont des cotes théoriques, jamais des cotes de bookmakers. Aucune cote bookmaker n'est publiée par ce flux.
- Les analyses automatiques quotidiennes restent planifiées et séparées des conversations interactives. Les limites gratuites des fournisseurs externes restent indépendantes, non cumulables à l'infini et peuvent évoluer.
- L'analyse IA nécessite une connexion et n'est pas présentée comme un pronostic garanti.

## Agenda multisport et API-SPORTS
- L'agenda « À venir » utilise maintenant un seul endpoint agrégé sur sept jours, au lieu de 56 appels navigateur indépendants. Les données sont normalisées côté serveur et conservent le fournisseur et l'identifiant d'origine pour les liens vers les détails.
- API-SPORTS est prioritaire dès que le secret Cloudflare `API_SPORTS_KEY` est configuré : API-Football (football), API-Basketball, API-Baseball, API-Hockey et API-Rugby. Les calendriers, scores, statuts, compétitions, identifiants et logos sont normalisés côté serveur.
- La clé API-SPORTS est personnelle et ne doit jamais être commise dans GitHub ni exposée au navigateur. Le plan gratuit officiel annonce 100 requêtes/jour par API et 10 requêtes/minute ; les calendriers multisports sont mis en cache 24 heures (football 6 heures) et les flux live 20 minutes pour rester sous les quotas.
- Sans clé, les sources publiques ESPN (non officielles) et TheSportsDB restent des solutions de secours avec leur couverture limitée. L'interface ne fabrique aucun résultat.
- Tennis, cricket et sports automobiles conservent ESPN/TheSportsDB en secours selon leur couverture. Les disciplines restantes nécessitent encore une source vérifiée ; elles ne sont jamais remplies par des scores inventés.
- L'historique 90 jours interroge API-Football (football si la clé est présente), SportScore (football, basketball, cricket et tennis, avec cache quotidien), ESPN et l'archive D1. TheSportsDB reste un dernier repli à couverture limitée. Les périodes réellement couvertes sont toujours indiquées.
- Les statistiques live football peuvent utiliser l'identifiant API-SPORTS du match pour récupérer le résumé, les événements et les statistiques de la rencontre. Les identifiants de fournisseurs ne sont pas interchangeables.

## Notifications push PWA
- Les abonnements Web Push sont conservés dans Cloudflare D1 ; les clés VAPID sont des secrets Cloudflare Worker, jamais des variables publiques du dépôt.
- Le Worker envoie les notifications de buts, débuts/fins de rencontres, nouvelles rencontres et actualités détectées par le planificateur.
- Sur iPhone/iPad, l'utilisateur doit installer la PWA depuis Safari, ouvrir l'application installée et autoriser les notifications. Web Push iOS nécessite iOS/iPadOS 16.4 ou ultérieur.
- L'envoi est déclenché côté serveur même lorsque l'application est fermée ; la livraison finale dépend toutefois des autorisations et du service push Apple/navigateur.

## Base de données distante
- Cloudflare D1 contient les tables sports, compétitions, équipes, rencontres, événements, prédictions et état de synchronisation des fournisseurs.
- Des tables de quotas protègent l'utilisation quotidienne de TheSportsDB et Workers AI.
- Le catalogue de neuf sports est initialisé dans la migration SQL.
- L'endpoint de santé vérifie réellement l'accès à D1 ; le catalogue est exposé via `/api/sports`.

## Stack
- React + TypeScript + Vite.
- Cloudflare Workers + Static Assets + Workers AI.
- Cloudflare D1 et KV.
- IndexedDB locale sur l'appareil.
- GitHub Actions : cache npm, installation propre, vérification TypeScript, tests, build, puis migrations D1 et déploiement uniquement après succès sur main.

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
