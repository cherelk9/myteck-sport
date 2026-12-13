# MYTECK SPORT — plan d'implémentation hybride D1 + Neon

## Architecture cible

- D1 est l'autorité de sécurité : allowlist des deux comptes, hashes de mots de passe, sessions, jetons de première configuration à usage unique, tentatives de connexion.
- Neon est la base primaire métier : catalogue des sports, compétitions, équipes, rencontres, résultats, notifications métier, analyses, prédictions, données fournisseurs, quotas et apprentissage des modèles.
- KV est un cache, jamais une autorité indépendante d'authentification. Le cache de session doit être invalidé à la déconnexion et ne doit pas prolonger la session au-delà de son expiration.
- NEON_DATABASE_URL reste un secret Worker côté serveur uniquement.

## Session de 24 heures

Les nouvelles sessions émises par la branche ont une échéance serveur de 24 heures et un cookie HttpOnly; Secure; SameSite=Lax avec Max-Age=86400. Les sessions précédemment émises conservent leur échéance actuelle afin d'éviter une déconnexion massive imprévue. Le cache KV conserve une session déjà validée jusqu'à l'échéance de cette session; le logout supprime la session et sa clé KV.

La session 24 h réduit les connexions répétées, mais elle ne réduit pas à elle seule toutes les lectures D1 : chaque requête protégée peut encore devoir valider sa session, et les lectures de comptes, tentatives de connexion, setup et logout restent des opérations D1. Le cache réduit ces lectures après validation initiale.

## Audit du Worker

Le dernier inventaire de src/worker.ts identifie environ 111 occurrences d'accès directs à env.DB. Elles couvrent :
- Authentification : auth_users, auth_sessions, auth_setup_tokens, auth_login_attempts.
- Push : push_subscriptions.
- Métier : sports, competitions, teams, fixtures, fixture_events, sport_notifications, sport_daily_analyses.
- Prédictions et statistiques : ai_predictions, predictions.
- Apprentissage : m_sports_model_state, m_sports_team_ratings, m_sports_team_ratings_staging, m_sports_training_fixtures, m_sports_training_runs.
- Synchronisation et quotas : provider_sync_state, provider_daily_usage, ai_daily_usage, ai_daily_auto_usage, ai_daily_auto_quota.

La branche inclut déjà des lectures Neon pour M Predictions / M Statistics et des accès Neon à l'état des modèles/entraînement. Cependant, de nombreux endpoints, écritures, tâches planifiées, notifications et synchronisations fournisseurs utilisent encore D1. Cette branche n'est donc pas encore le cutover hybride complet.

## Règles de routage

1. Toutes les données d'identité et de session restent uniquement dans D1. Aucun mot de passe, hash, jeton de session ou jeton de bootstrap ne doit être copié dans Neon.
2. Les données métier normales doivent utiliser Neon comme source primaire.
3. Les erreurs SQL, erreurs de validation, bugs applicatifs ou erreurs de schéma ne doivent jamais déclencher automatiquement un failover vers D1.
4. Un failover lecture vers D1 n'est autorisé que pour une table métier dont une copie de secours récente, complète et contrôlée existe.
5. Ne pas accepter une écriture métier sur D1 en prétendant qu'elle est persistée dans Neon. Une écriture pendant une panne doit être enregistrée dans un journal durable avec clé idempotente, puis rejouée et réconciliée.
6. Si Neon est indisponible et qu'aucune copie D1 fraîche n'est disponible, les fonctions dépendantes doivent afficher un état dégradé explicite plutôt que renvoyer des données inventées ou silencieusement périmées.
7. Après reprise de Neon, vérifier la connectivité, appliquer le journal de reprise idempotent, comparer les compteurs/empreintes et seulement ensuite rétablir le trafic primaire.

## Pourquoi D1 ne peut pas être un secours automatique sans réplication

Si D1 ne contient que les tables d'authentification, elle ne peut pas répondre aux lectures des fixtures, compétitions, équipes, prédictions ou statistiques. Pour servir de secours, un périmètre réduit de données métier doit être répliqué vers D1. Cette réplication consomme elle-même le quota D1; elle doit donc être limitée aux données nécessaires et dimensionnée selon le budget gratuit.

Les grands jeux historiques d'entraînement peuvent rester dans Neon. Pendant une panne Neon, les fonctions d'entraînement peuvent être suspendues si D1 ne détient pas une copie complète et cohérente de ces données.

## Garde-fous de sécurité

- Conserver l'allowlist stricte : ongouda.lionel.cherel@gmail.com et cherel.elembe@facsciences-uy1.cm.
- Ne pas réutiliser l'ancien jeton bootstrap codé en dur dans une migration historique.
- Ne pas migrer les anciens hashes, sessions ou jetons.
- Le bootstrap doit utiliser un secret aléatoire, à usage unique, expirant rapidement, fourni hors du dépôt et jamais écrit dans les logs.
- Garder les cookies HttpOnly, Secure, SameSite=Lax; valider l'origine/CSRF des opérations sensibles.
- Vérifier la limitation des tentatives et les protections contre les appels concurrents de première configuration.
- Vérifier les droits sur chaque route, y compris les jobs planifiés et les routes d'administration.
- Ne jamais exposer le secret Neon au client.

## Portée de cette PR

Cette PR combine les changements Neon déjà présents pour M Predictions/M Statistics et l'apprentissage avec la réduction à 24 h des nouvelles sessions. Elle ne met pas encore en œuvre la migration de tous les 111 accès D1, la réplication métier de secours, la file d'écritures durable, le basculement automatique ni la réconciliation. Elle doit rester en brouillon et ne pas être déployée en production tant que ces étapes et leurs tests d'intégration ne sont pas terminés.

## Tests de cutover obligatoires

- Neon normal, quota Neon dépassé, connexion Neon coupée, délai d'attente, erreur SQL, schéma incompatible.
- Lecture D1 de secours avec copie métier volontairement ancienne : refuser le fallback si la fraîcheur dépasse le seuil.
- Écriture métier pendant panne : clé idempotente, persistance durable, rejeu sans doublon, réconciliation.
- D1 indisponible : auth/session cache et opérations sensibles doivent suivre une politique documentée sans accorder un accès non vérifié.
- Vérifier logout, expiration 24 h, rotation/invalidation des sessions, limitation de tentatives et bootstrap.
- Smoke tests de toutes les routes critiques et tâches planifiées.
- Garder le Worker et les données D1 de production intacts jusqu'à validation et bascule contrôlée.