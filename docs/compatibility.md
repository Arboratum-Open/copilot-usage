# Compatibilité

| Plateforme | Niveau de validation du stockage portable |
|---|---|
| macOS arm64 | Suite Node et Chrome ; installation locale du paquet et ouverture avec le runtime Copilot officiel. La préférence et le CSV utilisent le dossier macOS existant. |
| Linux arm64 | Suite Node et Chromium sous Docker, avec SDK simulé et bases SQLite de test : verrou interprocessus, langue, sessions et missions, et enregistrement du CSV. Pas de recette dans l’app Desktop native. |
| Windows | La résolution du dossier utilisateur est testée. Les binaires Windows de Node 24 et 26 n’ont pas démarré sous Wine sur cet hôte ; le stockage en conditions réelles et la recette Desktop native restent à vérifier. |

Pour une recette hors de Desktop, exécuter `npm test` puis `npm run smoke` avec Chromium ou Chrome (`CHROME_PATH` si nécessaire). Cette recette ne valide ni les droits de l’app installée, ni le format des bases créées par une autre version de Desktop.

## Hôte Desktop de référence

| Composant | Vérification sur le Mac de référence |
|---|---|
| Desktop | Version `1.8.0`, hôte macOS local, Apple M4 Pro / arm64. La session a chargé le fournisseur utilisateur. Mode protégé/isolé de l’application : inconnu. |
| Runtime CLI intégré | Version `1.0.126-4` dans les déclarations et le chemin de lancement observé ; aucune validation via CLI autonome. |
| SDK hôte | Fourni avec Desktop, protocole `4` déclaré. Version semver non exposée ; aucune dépendance SDK embarquée. |
| Node de l’extension | `24.22.3` arm64 dans le callback Desktop. `node:sqlite` chargé et ouvert en lecture seule. |
| Terminal et interface hors Desktop | Node `26.15.1`, npm `11.21.3`, Chrome `159.0.8154.113`. La simulation ne valide pas les permissions ou la facturation de Desktop. |

Contrat de référence : `copilot-sdk/docs/extensions.md`, `canvas.d.ts`, `session.d.ts`, `extension.d.ts`, `generated/rpc.d.ts` et `generated/session-events.d.ts` du bundle installé. `src/sdk.d.mts` ne modélise que la surface utilisée. Les valeurs des RPC sont `unknown` à la frontière et leur forme est contrôlée avant projection.

| Appel | Chemin et preuve |
|---|---|
| Activation | `joinSession({ canvases: { definitions: [createCanvas(…)] } })`. `extension.json` annonce le Canvas et `verify_local`. Le fournisseur était dormant avant la première ouverture dans Desktop. |
| Callbacks | `open(ctx)`, `actions[].handler(ctx)` et `onClose(ctx)`. `ctx.session.sessionId === ctx.sessionId` observé au retour de l’action. Aucune référence conservée depuis `joinSession()` ; aucun contexte sérialisé. |
| Quota | `ctx.session.rpc.quota.get()` : état local, retour observé. `ctx.session.rpc.quota.refresh()` : distant, déclenché par le bouton dans Desktop. Le relevé réel `premium_interactions` contenait un pourcentage restant en AI Credits et un renouvellement, affichés sans portée individuelle établie. Les autres catégories n’ont pas été agrégées. Le type expose le statut HTTP d’une observation, pas de durée de reprise ; aucun nouvel essai automatique sur 429. |
| Client serveur | `client.rpc.account.getQuota({})` n’est pas une méthode de `ctx.session`. Aucun client authentifié correspondant exposé publiquement par le callback vérifié. |
| Métadonnées du compte | `ctx.session.rpc.gitHubAuth.getStatus()` et `ctx.session.rpc.account.getActive()` ont répondu dans Desktop. La première méthode expose le bloc `copilotUser` sans jeton ; la seconde lit le compte déjà sélectionné. D10 est déclenché séparément, sans changement de compte, sans lecture de secret et sans repli HTTP. |
| Lecture fraîche du profil | Le SDK embarqué contient `session.gitHubAuth.refreshCopilotUser({ apply: false })` dans sa surface interne. La sonde lancée depuis le Canvas réel a renvoyé `NO_METHOD` avant toute requête. Aucun appel interne ni mécanisme de contournement n’est livré. |
| Événement | `ctx.session.on('session.quota_observation', fn)` retourne un désabonnement. Abonnement réussi dans Desktop, réception non observée. Ne pas déclencher de modèle pour tester. |
| Usage et contexte | `ctx.session.rpc.usage.getMetrics()` et `ctx.session.rpc.metadata.contextInfo({ resolveOutputTokenLimit: false })` ont répondu dans Desktop. Le deuxième n’autorise pas le démarrage d’un fournisseur pour résoudre une capacité. |
| Transport | URL HTTP privée vers un serveur `127.0.0.1` à port éphémère. Le navigateur embarqué a chargé le HTML, le module et l’état local. Aucun pont DOM privilégié. |

**Rechargement observé :** après la copie du bundle utilisateur, l’action d’agent `extensions_reload` a listé `user:copilot-usage` dormant ; `open_canvas` a démarré le fournisseur. La relance avec le même `instanceId` a conservé l’URL. Après mise à jour et rechargement, l’ancien serveur ne répondait plus ; la même instance a retrouvé un nouveau serveur. Un paramètre d’ouverture invalide et l’action réservée `canvas.open` ont été refusés par le runtime. Le chemin standard de `COPILOT_HOME` a été validé dans Desktop. Le chemin personnalisé est testé par l’installateur avec un répertoire temporaire ; la propagation d’une variable personnalisée à Desktop n’a pas été vérifiée.
