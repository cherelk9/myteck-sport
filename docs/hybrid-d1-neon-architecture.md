# MYTECK SPORT — Architecture hybride D1 + Neon

Statut : proposition d'implémentation isolée, non activée en production.

## Répartition des responsabilités

- Cloudflare D1 reste l'autorité pour les comptes autorisés, les hashes de mots de passe, les sessions, les jetons de configuration à usage unique et les tentatives de connexion.
- Neon est la base primaire pour les données métier et sportives : sports, compétitions, équipes, rencontres, statistiques, prédictions, résultats, analyses, quotas fournisseurs et états d'entraînement.
- Cloudflare KV sert uniquement de cache de validation de session et de cache applicatif ; il ne devient jamais la source d'autorisation durable.
- Les secrets de connexion Neon restent exclusivement dans les secrets Worker. Aucun secret, hash de mot de passe ou jeton de session ne doit être exporté vers Neon ou les journaux.

## Sessions et consommation D1

- Une nouvelle session créée après cette modification expire au bout de 24 heures.
- Le cookie est HttpOnly, Secure, SameSite=Lax, Path=/ et sa durée correspond à 24 heures.
- Le Worker conserve en cache KV une session déjà validée jusqu'à son expiration afin d'éviter une lecture D1 à chaque requête.
- Le cache n'accorde jamais un accès sans jeton de session valide et ne remplace pas le contrôle initial dans D1.
- La déconnexion supprime la session D1 et invalide la clé de cache correspondante.
- Les sessions déjà émises avant ce changement conservent leur échéance existante ; ne pas les supprimer en masse sans décision explicite et vérification de l'impact utilisateur.

## Comportement normal et panne Neon

1. En fonctionnement normal, les lectures et écritures métier passent par Neon.
2. D1 ne doit pas être interrogée pour les données sportives à chaque requête.
3. Une panne Neon ne doit pas provoquer un basculement aveugle vers D1.
4. Un fallback D1 n'est autorisé que pour les tables dont le schéma, la fraîcheur et la couverture ont été vérifiés.
5. Les écritures acceptées pendant une panne doivent recevoir un identifiant idempotent et être conservées dans une file durable avant d'être annoncées comme enregistrées.
6. Au retour de Neon, la file est rejouée de façon idempotente, puis les écarts sont contrôlés avant de réactiver le trafic normal.
7. Une erreur SQL, une erreur de validation ou un bug applicatif ne doit pas être interprété comme une indisponibilité de Neon.

## Limite fondamentale du fallback

D1 ne peut pas servir de base de secours aux données sportives si elle ne contient que les tables d'authentification. Pour permettre le retour temporaire sur D1, il faut maintenir une copie de secours vérifiée d'un périmètre métier clairement défini. Les gros jeux d'entraînement historiques peuvent rester uniquement dans Neon si les fonctionnalités correspondantes sont explicitement désactivées ou dégradées pendant une panne.

La réplication de secours doit être conçue et mesurée pour ne pas réintroduire une consommation D1 excessive. Les données ne doivent pas être écrites indépendamment dans deux bases sans journal d'opérations, clés idempotentes et stratégie de réconciliation.

## Sécurité obligatoire avant activation

- Conserver strictement l'allowlist des deux comptes autorisés dans le code serveur.
- Utiliser des jetons de configuration aléatoires, à durée courte et à usage unique ; ne jamais réutiliser un jeton bootstrap codé en dur dans une ancienne migration.
- Ne jamais exporter les anciens hashes de mots de passe ou les anciens jetons de session.
- Limiter les tentatives de connexion et protéger le processus de première configuration contre les appels concurrents.
- Ne pas exposer NEON_DATABASE_URL au navigateur ni dans les logs.
- Vérifier les droits d'accès de chaque route, notamment les routes d'écriture et les tâches planifiées.
- Prévoir un retour arrière qui ne supprime ni D1 ni Neon et ne perd pas les écritures acceptées.

## Gates avant déploiement

- Inventaire complet des accès D1 et classement par fonction/table.
- Vérification des schémas, index, contraintes et compatibilités SQL D1/Neon.
- Tests des chemins Neon disponible, Neon indisponible, quota dépassé, erreur SQL et reprise.
- Tests de cohérence et de rejeu idempotent.
- Tests de sécurité des sessions, du logout, des tentatives de connexion et du bootstrap.
- Smoke tests sur un environnement isolé.
- Déploiement contrôlé uniquement après validation CI et tests runtime.
- Garder D1 intacte comme source de retour arrière pendant la période de stabilisation.

## État de la présente branche

Cette branche applique uniquement la durée de 24 heures aux nouvelles sessions de connexion. Elle ne met pas encore en œuvre la réplication de secours ni le basculement automatique. Ne pas fusionner ni déployer en production sur la seule base de ce document.
