# Recette du diagnostic

1. Après `npm run build && npm run install:local`, faites lancer `extensions_reload` depuis l’agent d’une session Desktop **locale**. Ouvrez le Canvas ID `copilot-usage`, sans entrée particulière pour le mode réel, ou avec `{"mode":"fixture"}` pour la simulation. Les métriques et le contexte de **Session active** ou **Mission active** se chargent à l’ouverture puis toutes les 30 secondes. Une fois visible, le panneau tente aussi un premier relevé du quota, puis un toutes les cinq minutes.
2. Demandez à Copilot de lancer l’action `verify_local` sur l’onglet Usage. Le rapport expurgé ne contient pas les montants. Cette action ne déclenche pas D04.
3. Le bouton **Actualiser le quota GitHub** permet de vérifier D04 à la demande ou de reprendre un suivi en pause. Attendez la réponse avant de réessayer. Ne changez pas d’identité et ne contournez pas un refus. Le résultat SDK peut conserver un relevé ancien : l’heure de consultation ne garantit pas la fraîcheur de l’observation.
4. Fermez l’onglet par la croix pour arrêter les actualisations. Les magasins Copilot et les rapports déjà enregistrés ne sont pas modifiés.

**D10 — Sonde du compte SDK (recette historique).** Desktop a renvoyé un relevé du compte actif en AI Credits, avec plafond d’allocation, solde, pourcentage restant, dépassement et renouvellement. Dans la recette réelle, il est resté périmé après une actualisation explicite D04 et sa portée individuelle n’a pas pu être établie. Le rapport ne reçoit que les indicateurs de présence, l’état et l’unité, pas les valeurs ni l’identité. Ne comparez pas un relevé périmé à **Usage this cycle**.

## Matrice P0

| ID | Niveau confirmé | Reste à vérifier |
|---|---|---|
| D01 | Desktop : découverte utilisateur, activation, RPC, rendu navigateur embarqué et réouverture de la même instance. | Fermeture par le bouton du panneau Desktop. |
| D02 | Desktop : contexte correspondant dans la session courante. | Comparer avec une seconde session existante. |
| D03 | Desktop : `providerQuotas` et `snapshots`, unité AI Credits et date de renouvellement d’un budget observées. Simulé : péremption après 15 minutes ou au renouvellement. | L’horodatage du relevé n’a pas pu être isolé pour la lecture réelle ; le renouvellement seul ne prouve ni le cycle complet ni la portée individuelle. |
| D04 | Desktop : le clic explicite a renvoyé une observation en AI Credits. Simulé : sérialisation des appels, délai et refus distincts. | La portée individuelle et le cycle restent non établis. |
| D05 | Contrat SDK : appel serveur, client lié à Desktop non exposé. | Rien à appeler avec ce contrat ; pas de client de secours. |
| D06 | Desktop : abonnement accepté. Simulé : réception, qualification de l’observation isolée, refus d’un événement incompatible et nettoyage. | Réception passive d’une observation réelle. |
| D07 | Desktop : métriques de session disponibles ; détail local par modèle rapproché du cumul Desktop. | Pas d’attribution par jour ni de preuve de couverture des sous-agents. |
| D08 | Desktop : occupation et capacité actuelles présentes. | Pas de cumul dérivé de cette mesure. |
| D09 | Desktop : deux magasins détectés en lecture seule. Le classement réel confirme les trois tris ; les cumuls Desktop concordent avec les événements dédoublonnés sur l’échantillon. Simulé : WAL actif inchangé, verrou, schéma inconnu, fichier absent. | La couverture des crédits et des sous-agents n’est pas garantie ; les sources ne sont jamais additionnées. |
| D10 | Desktop : correspondance entre le statut GitHub et le compte actif dans cette session ; métadonnées de quota présentes, relevé périmé. Simulé : contexte différent, unités en conflit et données expurgées. | Fraîcheur et portée individuelle à confirmer, puis comparaison GitHub ; changement d’identité ou de tenant réel non testé. Aucun cache global ou persistant. |
| D11 | Desktop : le formulaire a signalé qu’aucun consommé individuel comparable n’était disponible. Simulé : comparaison par unité, cycle, fraîcheur et précision. | Concordance chiffrée non vérifiable avec les données actuelles du SDK. |
| D12 | Simulé : dix ouvertures/fermetures, abonnements retirés, serveurs injoignables après fermeture. | Fermeture utilisateur Desktop et panne réseau réelle. |

## Mesures reproductibles

`npm test` : premier HTML local et inspection SQLite d’un magasin WAL de 10 000 sessions synthétiques, **15 ms** sur Mac Apple M4 Pro. `npm run smoke` : installation temporaire réelle, activation du bundle avec SDK simulé, premier panneau Chrome à **320 px** en **105 ms**, navigation clavier et rafraîchissement du tableau de bord. Les deux tests imposent un budget de 2 s, sans attendre le réseau. Ces chiffres ne mesurent pas la latence de facturation ni le rendu du panneau Canvas à 320 px dans Desktop.

Une exécution Desktop a produit un export expurgé privé. Le fichier réel n’est pas livré avec le dépôt ; [`diagnostic-fixture.json`](diagnostic-fixture.json) est fictif.

Pour la recette du classement, ouvrez **Classement des sessions locales → Charger les sessions** et essayez les trois tris. Le test Chromium à 320 px a exercé le changement de tri et vérifié que l’aperçu n’incluait pas le classement. Sur le même Mac, le HTML, les métadonnées SQLite et deux pages de classement sur 10 000 sessions synthétiques ont pris **27 ms** ensemble.

Sur une session de la liste, ouvrez **Détail par modèle**. Le test dans Desktop a obtenu une ventilation et une concordance des tokens et des crédits avec le cumul enregistré, sans déclencher D04. Le test Chromium ouvre la ventilation d’une fixture multi-modèle et vérifie que ses données restent hors de l’aperçu d’export.

Pour vérifier les filtres, saisissez le numéro d’une ligne et une plage de dernière activité, puis rechargez. La ligne conserve son numéro et ses totaux si elle est incluse. En simulation dans le fuseau `Europe/Brussels`, Chromium a vérifié qu’une journée de passage à l’heure d’été couvre 23 heures et qu’une journée de retour à l’heure d’hiver en couvre 25.

Dans **Détail par modèle**, **Filtrer sur…** applique le nom exact observé. Vérifiez que la session apparaît une seule fois et que son cumul ne change pas. La sélection sur 10 000 sessions synthétiques a pris **15 ms** sans attendre le réseau.

Dans **Projet Desktop**, sélectionnez un numéro ou une catégorie sans numéro. Desktop a confirmé la sélection d’une session liée et l’isolation des sessions non attribuées. Les catégories multi-projets et les worktrees répétés sont vérifiés sur fixtures.

**Calculer la synthèse locale** doit indiquer la couverture des sessions, les appels par modèle, les crédits mesurés et l’éligibilité au calcul du cache. Desktop a produit une synthèse et un aperçu CSV anonymisé, sans actualiser le quota ni enregistrer les chiffres de cette vérification. La simulation a vérifié la déduplication, le calcul des parts et le refus de sauvegarder sans aperçu préalable.

Réduisez ensuite la plage **Appels depuis / jusqu’au** et recalculez. Desktop a confirmé la sélection d’un intervalle horodaté précis, l’invariance du classement et l’invalidation de l’ancien aperçu CSV. Les fixtures couvrent les bornes, les doublons contradictoires, les dates manquantes et l’interprétation du calendrier de Bruxelles dans Chromium à 320 px.
