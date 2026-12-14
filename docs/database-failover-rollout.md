# MyTeck Sport — D1 principal, Neon complémentaire et continuité

## Architecture contractuelle

D1 reste la base principale de l'application. Neon ne remplace pas D1 et aucun basculement global ne doit transférer automatiquement l'autorité métier de D1 vers Neon.

La disponibilité est organisée **par domaine et par table**, avec une autorité explicite, une stratégie de lecture et une stratégie d'écriture propres à chaque donnée.

### Règles non négociables

1. Les données dont l'autorité appartient à D1 continuent d'être écrites et validées par D1 en fonctionnement normal.
2. Les données volumineuses ou spécialisées déjà hébergées dans Neon restent accessibles depuis Neon. D1 peut les consommer sans les recopier systématiquement.
3. Pour chaque donnée D1 indispensable à la continuité, Neon peut héberger une copie de secours synchronisée. Cette copie ne devient jamais automatiquement une autorité concurrente.
4. Pour chaque donnée Neon nécessaire à une fonction de secours, D1 peut conserver une projection/copie adaptée lorsque c'est techniquement et économiquement raisonnable.
5. Une écriture acceptée pendant une panne est enregistrée dans un journal durable avec une clé d'idempotence, un horodatage/version et une politique de conflit. Aucun succès ne doit être annoncé avant confirmation durable.
6. Le retour d'une base ne déclenche pas de remplacement aveugle. La réconciliation compare les versions, les clés et les empreintes, conserve les lignes présentes d'un seul côté et met les conflits en quarantaine.
7. Les données d'authentification et de sécurité (utilisateurs, sessions, jetons de configuration, tentatives de connexion) restent sous l'autorité de D1. Toute continuité d'authentification via Neon doit être une copie de secours explicitement conçue et testée, jamais une migration de responsabilité implicite.
8. Les abonnements push et les paramètres de sécurité restent sous l'autorité de D1 tant qu'une politique de secours spécifique n'a pas été validée.
9. Les appels directs D1 qui sont intentionnels (authentification, sécurité, journal de secours et données D1-authoritative) sont conservés. Les autres accès doivent passer par des adaptateurs de domaine pour permettre la lecture de secours.
10. Une panne de Neon ne doit pas interrompre les fonctions servies par D1. Une panne de D1 doit laisser accessibles depuis Neon les fonctions dont les données nécessaires sont présentes et cohérentes. Les fonctions qui dépendent obligatoirement d'une écriture D1 doivent être explicitement dégradées, jamais faussement déclarées disponibles.

## Matrice d'autorité à finaliser avant toute bascule

| Domaine | Autorité normale | Secours attendu | Règle |
|---|---|---|---|
| Comptes, sessions, jetons, sécurité | D1 | Copie Neon chiffrée/minimisée uniquement si un mécanisme sûr est validé | D1 reste autoritaire |
| Abonnements push | D1 | Copie de secours optionnelle | Ne pas déplacer l'autorité |
| Catalogue sportif opérationnel | D1 selon les tables existantes | Neon pour les lectures disponibles et données complémentaires | Fusion par identifiants stables |
| Archives historiques et données volumineuses d'entraînement | Neon lorsqu'elles y sont déjà gérées | D1 pour les fonctions qui ont une copie locale | Pas de dépendance unique non signalée |
| Notes Elo / modèles publiés | Autorité explicite à définir par version et sport | Copie vérifiée sur l'autre base | Publication atomique, conserver le dernier modèle valide |
| Pronostics IA et résultats | Autorité à définir par type d'opération | Journal et miroir idempotents | Pas de divergence silencieuse |
| Notifications utilisateur | D1 tant que cette table est D1-authoritative | Miroir Neon pour lecture/continuité | Fusion sans perte, suppression par identifiants explicites |
| Analyses quotidiennes | Autorité à confirmer selon le chemin d'écriture | Miroir et lecture de secours | Version/horodatage obligatoire |

Cette matrice est une cible de travail, pas une affirmation que toutes les copies de secours sont déjà implémentées.

## État observé avant intervention — 14 décembre 2026

- D1 contient 2 comptes, 3 sessions, 1 jeton de configuration et 1 abonnement push.
- Neon contient actuellement 0 compte, 0 session, 0 jeton et 0 abonnement push.
- D1 contient 2 444 notifications ; Neon en contient 2 357.
- D1 contient 235 313 lignes d'historique d'entraînement ; Neon en contient 262 314.
- Les quantités observées sont égales pour les notes d'équipes (2 811) et les pronostics IA (112), mais l'égalité des comptes ne prouve pas l'égalité des clés et du contenu.
- Les tables de journal et d'état de secours existent sur la base D1 interrogée. La migration de PR doit néanmoins être comparée au schéma réel avant application.
- La branche PR #153 a des adaptateurs de replay pour les notifications, snapshots de modèles, lots d'historique, pronostics, bundles de fixtures et analyses quotidiennes. Les autres entités restent en quarantaine.
- La CI de la branche #153 a réussi, mais les tests de panne/récupération réels et les tests HTTP de production ne sont pas validés.
- Le code comporte encore des accès directs D1. Ils ne sont pas tous des défauts : certains doivent rester directs par contrat d'autorité. Les accès applicatifs restants doivent être classés table par table.

## Défaut de conception à corriger avant déploiement

La machine actuelle utilise les modes globaux `neon_primary`, `d1_fallback` et `reconciling`. Cette abstraction est incompatible avec la règle D1-principal si elle sert à changer globalement la source d'autorité.

Le scheduler appelle actuellement `nextDatabaseMode(... reconciliationVerified: false)`. En revenant de `d1_fallback`, il peut entrer dans `reconciling`, puis y rester, car aucune vérification indépendante n'est fournie. Il faut remplacer ce pilotage global par des états de santé/synchronisation par domaine ou table, en conservant D1 comme autorité par défaut.

Ne pas modifier les valeurs du CHECK constraint en production ni déployer une nouvelle machine d'état avant une migration additive, les tests de compatibilité et une procédure de rollback.

## Journal et réconciliation

- Le journal D1 doit enregistrer atomiquement chaque mutation de secours D1 et son opération à rejouer.
- Les écritures Neon à répliquer vers D1 doivent avoir un outbox/receipt équivalent côté Neon ou un mécanisme transactionnel équivalent.
- Chaque adaptateur doit définir insert/update/delete, clé stable, horodatage/version, hash, ordre de replay et règle de conflit.
- Les suppressions doivent utiliser la liste exacte des identifiants supprimés ; aucune suppression globale déduite d'une différence de comptage.
- Les opérations inconnues ou ambiguës sont mises en conflit/quarantaine, jamais interprétées automatiquement.
- Les opérations doivent être rejouables plusieurs fois sans doublon ni écrasement d'une version plus récente.
- Après reprise, vérifier les clés et hashes, pas seulement les nombres de lignes.

## Phases de réalisation

A. Cartographier les tables, les lecteurs, les écrivains et l'autorité actuelle sans modifier les données.
B. Définir et faire valider la matrice d'autorité par domaine/table.
C. Compléter les adaptateurs idempotents dans les deux directions, uniquement pour les tables éligibles.
D. Réconcilier les données existantes en mode additif : conserver les lignes propres à D1 et celles propres à Neon.
E. Tester isolément : D1 indisponible, Neon indisponible, interruption au milieu d'une écriture, interruption au milieu d'un replay, conflit et retour en ligne.
F. Exécuter des tests HTTP sur la version candidate et vérifier les parcours essentiels de l'application.
G. Déployer progressivement avec sauvegarde, observabilité, seuils d'arrêt et rollback testé.

## Limites opérationnelles à expliciter

Le journal actuellement hébergé sur D1 ne peut pas accepter une nouvelle écriture si D1 est lui-même indisponible. Pour atteindre la continuité d'écriture lors d'une panne D1, il faut un outbox durable côté Neon pour les domaines dont Neon peut prendre la responsabilité de secours. Pour les données strictement D1-authoritative, l'application doit soit utiliser une copie de secours avec règles de conflit sûres, soit refuser temporairement les écritures et expliquer la dégradation. Ne jamais prétendre qu'une écriture est sauvegardée si aucun stockage durable n'a confirmé.

Les caches navigateur ne remplacent pas un journal serveur durable. Les limites de quota, les erreurs de schéma et les erreurs métier ne doivent pas déclencher un basculement réseau automatique.

## Critères d'acceptation

- D1 est la source principale normale et reste l'autorité des domaines qui lui sont attribués.
- Neon fournit ses données aux fonctions qui en ont besoin sans exiger que D1 soit disponible.
- Une panne Neon ne bloque pas les fonctions D1.
- Une panne D1 laisse accessibles les fonctions couvertes par les données et outbox Neon, avec une dégradation explicite pour les autres.
- Les écritures acceptées durant une panne sont durables, idempotentes et réconciliées.
- Aucun compte, session, jeton, abonnement, notification, fixture ou modèle n'est supprimé par une synchronisation.
- Les conflits sont mesurés et résolus sans écrasement aveugle.
- Tests de type, build, tests unitaires, tests d'intégration, tests de panne et smoke tests de production candidate sont tous verts.
- La version en production et son rollback sont vérifiés avant d'annoncer le travail terminé.

## Statut

Cette mise à jour formalise la consigne d'architecture. Elle ne réalise pas à elle seule les adaptateurs, la réconciliation, les tests d'indisponibilité ou le déploiement. La production reste inchangée tant que les critères d'acceptation ne sont pas satisfaits.
