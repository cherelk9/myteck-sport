# MYTECK SPORT

Plateforme sportive indépendante : scores en direct, calendriers, classements, statistiques, actualités et analyses explicables par M SPORT.

## Principes
- Projet autonome : aucune dépendance fonctionnelle avec Myteck Play, Docs, Shop ou NovaShop.
- Priorité aux sources sportives gratuites et aux quotas gratuits documentés.
- Aucun flux vidéo sans autorisation de diffusion.
- Les probabilités de M SPORT sont des estimations, jamais des garanties.
- Secrets uniquement dans les secrets GitHub / Cloudflare, jamais dans Git.

## Stack initiale
- React + TypeScript + Vite pour une interface rapide.
- Cloudflare Workers + Static Assets pour l'hébergement et l'API.
- Cloudflare D1 pour les données persistantes et KV pour le cache.
- GitHub Actions : installation mise en cache, typecheck, tests, build, puis déploiement uniquement après succès.

## Développement
```bash
npm install
npm run dev
npm run check
npm run build
```

## Déploiement
Le workflow de production utilise les secrets GitHub `CLOUDFLARE_API_TOKEN` et `CLOUDFLARE_ACCOUNT_ID`. Aucun secret n'est stocké dans ce dépôt.

## État
Socle initial en cours de construction. Les données réelles seront intégrées par fournisseurs avec attribution, cache et gestion des quotas.
