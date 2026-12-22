# Copilot Usage

Extension Canvas utilisateur pour GitHub Copilot Desktop. **Usage** affiche les métriques de la session ou de la mission active. Le **Classement des sessions locales** trie les totaux enregistrés sur la machine par tokens, crédits ou activité. **Verdict D pour le budget individuel** : son consommé n’est pas vérifié. Le quota restant signalé par le SDK est une mesure distincte.

## Installation depuis le catalogue

Dans l’app GitHub Copilot, ouvrez **Customize**, puis les réglages à côté du sélecteur de marketplaces. Ajoutez `Arboratum-Open/copilot-usage`, cherchez **Copilot Usage** et cliquez sur **Install**. Ouvrez ensuite **Usage** dans une session locale et autorisez le lancement de l’extension si l’app vous le demande. Le plugin ne nécessite ni Node installé séparément, ni `npm`. Une politique d’entreprise peut restreindre l’ajout de marketplaces. Consultez la [compatibilité](docs/compatibility.md) pour distinguer la recette Desktop des tests hors de l’app.

Si l’extension a déjà été installée avec `npm run install:local`, désinstallez cette copie avant d’activer le plugin pour éviter deux fournisseurs du même Canvas.

## Installation locale pour le développement

Utilisez Node `26.15.1` pour la recette reproductible (`.node-version`). Desktop fournit son propre moteur et son SDK : le terminal ne les remplace pas.

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run build
npm run smoke
npm run install:local -- --dry-run
npm run install:local
```

Le test `smoke` utilise Chrome sur macOS ou Windows et Chromium sur Linux (`CHROME_PATH` permet de choisir l’exécutable). L’installation copie uniquement le bundle dans `extensions/copilot-usage/` sous `COPILOT_HOME` ou, par défaut, dans `.copilot` sous le dossier personnel. Elle exige un `COPILOT_HOME` absolu s’il est renseigné et refuse une extension étrangère. Voir la [découverte observée](docs/compatibility.md) et la [recette Desktop](docs/diagnostic.md).

Dans une session Desktop locale, demandez à Copilot de recharger les extensions et d’ouvrir **Usage** (`copilot-usage`). La vue d’ensemble charge les tokens, crédits mesurés et contexte à l’ouverture puis toutes les 30 secondes, indépendamment du quota GitHub. L’action Canvas `verify_local`, accessible via Copilot, renvoie un diagnostic expurgé.

En haut du panneau, choisissez **Langue** → **Français**, **English** ou **Automatique**. Le panneau se recharge pour appliquer la langue et mémorise le choix sur cette machine pour les prochaines ouvertures. Le mode **Automatique** suit les préférences du navigateur intégré et utilise l’anglais si aucune langue n’est prise en charge. Les nombres et dates suivent la langue choisie. Le format des exports CSV reste identique.

Si Desktop connaît des sous-sessions, **Mission active** affiche le cumul de la coordinatrice et de ses descendantes, même archivées. Chaque ligne affiche sa consommation enregistrée, le modèle, le thinking et la capacité connus. Une session ouverte affiche aussi son dernier contexte enregistré. Les métriques manquantes sont signalées ; elles ne sont pas comptées comme des zéros.

Cliquez sur **Voir le classement**, puis **Charger les sessions**. Filtrez par numéro de session, date de dernière activité, projet Desktop ou modèle exact. Les raccourcis sur la ligne et son **Détail par modèle** appliquent directement les filtres. Les totaux couvrent toujours la session entière.

Pour mettre à jour, reconstruisez et relancez l’installation. Dans chaque session Desktop où **Usage** était déjà ouvert, demandez à Copilot de recharger les extensions puis de rouvrir l’onglet. Recharger depuis une seule session ne met pas à jour les panneaux des autres sessions.

`npm run restore:local` échange les deux dernières versions installées. `npm run uninstall:local -- --dry-run`, puis `npm run uninstall:local` enlève le bundle courant sans toucher aux données Copilot, à la sauvegarde précédente ou aux rapports. P0 ne crée aucun historique.

Sous le classement, **Calculer la synthèse locale** regroupe les événements par modèle pour toutes les sessions sélectionnées. Les champs **Appels depuis / jusqu’au** limitent cette synthèse aux appels horodatés, sans modifier les cumuls du classement. **Aperçu CSV des groupes affichés** prépare un export anonyme, enregistré uniquement au clic dans le même dossier privé que les rapports. La synthèse n’est pas un relevé de facturation et ne déclenche aucun appel GitHub.

Ce dossier contient aussi la préférence de langue et le verrou de rafraîchissement du quota. Son emplacement dépend de la plateforme : `~/Library/Application Support/Copilot Usage` sur macOS, `$XDG_DATA_HOME/Copilot Usage` sur Linux (`~/.local/share/Copilot Usage` par défaut), `%LOCALAPPDATA%\Copilot Usage` sur Windows (`%USERPROFILE%\AppData\Local\Copilot Usage` par défaut).

Le panneau affiche les parts utilisée et restante du **quota Copilot**, ou l’état illimité, ainsi que le renouvellement si le SDK le fournit. Le relevé n’est pas exporté et expire après 15 minutes au plus, ou dès le renouvellement indiqué s’il intervient avant. Il ne représente pas nécessairement la carte **Usage this cycle** du compte.

Le quota se charge dès l’ouverture du panneau visible, puis toutes les cinq minutes, sans réglage. Si un autre contrôle retarde le relevé, le panneau réessaie après 15 s, 30 s, 1 min, puis toutes les 5 min jusqu’au succès. Le suivi se met en pause si le compte change ou si le relevé échoue. Un clic sur **Actualiser le quota GitHub** relance le suivi si le relevé réussit. Aucun nouvel appel automatique de quota ne part quand le panneau est masqué.

## Préparer une version

Mettez à jour la version dans `package.json`, son lockfile, le manifeste du plugin et `.github/plugin/marketplace.json`. Exécutez `npm run package:plugin` pour régénérer le bundle suivi dans `plugins/copilot-usage/`, puis `npm run package:plugin -- --check` pour vérifier que les sources compilées et le paquet correspondent. L’aperçu `assets/preview.png` du plugin ne montre que des données fictives.

Après publication d’un tag, utilisez le [formulaire External Plugin](https://github.com/github/awesome-copilot/issues/new?template=external-plugin.yml) avec le chemin `plugins/copilot-usage`, la version, le tag et son SHA complet, la licence MIT et le mot-clé `canvas`. Le catalogue intégré Awesome Copilot nécessite une revue séparée ; publier le catalogue Arboratum Open ne soumet pas le plugin automatiquement.

Voir les [sources](docs/data-sources.md), les [décisions](docs/decisions.md) et les [notices](docs/licenses.md).
