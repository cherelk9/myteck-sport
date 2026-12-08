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
- M SPORT utilise une chaîne de fournisseurs : Groq, Gemini et OpenRouter lorsqu'une clé serveur est configurée, puis plusieurs modèles Cloudflare Workers AI. Le contexte de la conversation est transmis au modèle suivant.
- Les données manquantes sont signalées ; l'assistant ne doit pas inventer de forme, statistiques ou probabilités et ne donne pas de conseils de pari.
- Les probabilités Bet Better sont des estimations du modèle et ses fair odds sont des cotes théoriques, jamais des cotes de bookmakers. Aucune cote bookmaker n'est publiée par ce flux.
- Les analyses automatiques quotidiennes restent planifiées et séparées des conversations interactives. Les limites gratuites des fournisseurs externes restent indépendantes, non cumulables à l'infini et peuvent évoluer.
- Les fournisseurs limités, saturés ou indisponibles sont temporairement mis en pause selon le code HTTP et l'en-tête `Retry-After`, puis le Worker essaie le fournisseur suivant.
- Les modèles Workers AI partagent toutefois les quotas du même compte Cloudflare ; multiplier les modèles ne multiplie pas le quota global. Les clés externes sont facultatives et ne sont pas présentes par défaut.
- Aucun fournisseur gratuit ne garantit une disponibilité illimitée 24 h/24. L'application conserve une réponse d'erreur explicite si tous les fournisseurs configurés échouent.
- L'analyse IA nécessite une connexion et n'est pas présentée comme un pronostic garanti.

## Agenda multisport et API-SPORTS
- L'agenda « À venir » utilise maintenant un seul endpoint agrégé sur sept jours, au lieu de 56 appels navigateur indépendants. Les données sont normalisées côté serveur et conservent le fournisseur et l'identifiant d'origine pour les liens vers les détails.
- API-SPORTS est prioritaire dès que le secret Cloudflare `API_SPORTS_KEY` est configuré : API-Football (football), API-Basketball, API-Baseball, API-Hockey et API-Rugby. Les calendriers, scores, statuts, compétitions, identifiants et logos sont normalisés côté serveur.
- La clé API-SPORTS est personnelle et ne doit jamais être commise dans GitHub ni exposée au navigateur. Le plan gratuit officiel annonce 100 requêtes/jour par API et 10 requêtes/minute ; les calendriers multisports sont mis en cache 24 heures (football 6 heures) et les flux live 20 minutes pour rester sous les quotas.
- Sans clé, les sources publiques ESPN (non officielles) et TheSportsDB restent des solutions de secours avec leur couverture limitée. L'interface ne fabrique aucun résultat.
- Tennis, cricket et sports automobiles conservent ESPN/TheSportsDB en secours selon leur couverture. Les disciplines restantes nécessitent encore une source vérifiée ; elles ne sont jamais remplies par des scores inventés.
- L'historique 90 jours interroge API-Football (football si la clé est présente), SportScore (football, basketball, cricket et tennis, avec cache quotidien), ESPN et l'archive D1. TheSportsDB reste un dernier repli à couverture limitée. Les périodes réellement couvertes sont toujours indiquées.
- Les statistiques live football utilisent les endpoints dédiés API-Football pour les statistiques et les événements. Le basketball utilise l'endpoint de statistiques d'équipe API-Basketball ; le hockey récupère ses événements API-Hockey. ESPN fournit des résumés/boxscores pour les ligues qu'il couvre. Les disciplines sans source de détail ne doivent pas afficher de chiffres inventés.
- Les identifiants externes sont conservés avec leur fournisseur d'origine. Les équipes sont rapprochées par une identité normalisée, et les rencontres à venir peuvent ouvrir directement la comparaison des deux équipes dans la page Statistiques.
- La couverture historique est calculée à partir des dates pour lesquelles des rencontres vérifiées ont réellement été reçues, pas simplement à partir de la longueur de la période demandée.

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

## M Sports Intelligence

The lightweight Elo learner trains from verified completed fixtures. Its historical football bootstrap imports public-domain OpenFootball season JSON for five major leagues, while current fixtures continue to arrive through the existing public sports providers. Validation metrics are withheld until the chronological holdout contains at least 30 matches. No paid data key is required for the OpenFootball archive.
