# Références et notices

Aucun code, ressource graphique ou fichier de référence externe n’est repris. Le point de départ local est le scaffold Canvas fourni par l’hôte. L’implémentation et les fixtures du dépôt sont nouvelles.

| Référence consultée | Révision et attribution |
|---|---|
| [pifydev/usage#1](https://github.com/pifydev/usage/pull/1) | Commits `0994502d61bdca193bb2f63d1fce7a86ce027757` et `34d81f5dc3dc5f8c1835f080802c48f76ee26e20`. Licence MIT, pifydev. Référence de séparation des autorités OAuth ; aucun adaptateur HTTP repris. |
| [AI Credits Breakdown](https://github.com/github/awesome-copilot/tree/60ca4d06715d0de9735bc1d1a13088b2a7cfbbed/extensions/ai-credits-breakdown) et [Chronicle Stats](https://github.com/github/awesome-copilot/tree/60ca4d06715d0de9735bc1d1a13088b2a7cfbbed/extensions/chronicle-stats) | `github/awesome-copilot` à `60ca4d06715d0de9735bc1d1a13088b2a7cfbbed`, licence MIT du dépôt. Entrées Canvas, `collector.mjs` et `db.mjs` consultés pour les emplacements et schémas. |
| [SDK Canvas Node](https://github.com/microsoft/copilot-sdk/blob/8db76d4eb77d3e26f4df8ae3d86d2d51cac086d2/nodejs/src/canvas.ts) et [Usage et facturation](https://github.com/github/docs/blob/c31498743de93403add24bf4f5ffcfe7812433c4/content/copilot/how-tos/copilot-sdk/features/usage-and-billing.md) | Références d’API publiques ; la version réellement testée est celle du bundle Desktop, pas ces commits. |
| [Documentation Canvas](https://docs.github.com/en/copilot/how-tos/github-copilot-app/working-with-canvas-extensions) et [Suivi des AI Credits](https://docs.github.com/en/copilot/how-tos/manage-and-track-spending/monitor-ai-usage) | Documentation GitHub, consultée pour la procédure Desktop et la comparaison manuelle. |

Les dépendances npm sont limitées à la compilation, à l’analyse statique et aux tests ; leurs versions figurent dans `package-lock.json`. Le bundle n’en distribue aucune.
