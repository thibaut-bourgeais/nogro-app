# Nogro : notes pour les agents et pour moi

Carnet d'entraînement et de nutrition (PWA) dont le coach est un LLM. Ce fichier garde la direction du projet, l'état des lieux et les idées. À relire avant de travailler, à mettre à jour après.

## Direction générale

- **L'IA au centre, l'utilisateur au minimum d'effort.** Chaque saisie manuelle pénible doit devenir une photo, un tap ou rien du tout.
- **Le coach tourne seul chaque soir** (~21 h) et écrit dans le dépôt de données. L'app est surtout un terminal de saisie et d'affichage.
- **Simple et sans build** : HTML/CSS/JS vanilla, aucune dépendance, aucune étape de compilation. À conserver tant que possible, y compris dans l'enveloppe Android.
- **Données privées dans un dépôt privé**, code public. Aucune donnée personnelle dans `nogro-app`.
- Utilisateur unique, interface en français, commentaires de code en anglais, commits en Conventional Commits.

## Architecture

- `nogro-app` (public, GitHub Pages) : `index.html`, `app.js` (~2500 lignes), `style.css`, `sw.js`.
  - Données dans `localStorage` (`nogro.v1`), synchro GitHub dans `nogro.sync` (hors sauvegarde), photos dans `nogro.photos` (miniatures, plus l'image complète tant qu'elle n'est pas envoyée).
  - Synchro : un seul fichier `nogro-data.json` via l'API Contents. Fusion : séances et mesures en union par id (tombstones dans `deleted`), `mealLog` en union par id (une entrée avec `est` gagne), profil/plan/repas/questionnaire du côté le plus récent (`updatedAt`).
- `nogro-data` (privé) : `nogro-data.json` et `photos/AAAA-MM-JJ/<id>.jpg`.
- **Contrat de données du coach du soir** : voir `README.md`, section « Evening coach run ».
- Pas de tests automatisés. Vérifier à la main avec `python -m http.server`, en désinscrivant le service worker si besoin.

## Exploitation

- **Déployer** : pousser sur `main`, GitHub Pages publie. **Incrémenter `CACHE` dans `sw.js`** à chaque déploiement, sinon les téléphones gardent l'ancienne version.
- **Coach du soir (cloud)** : tâche planifiée claude.ai « Nogro : coach du soir (21 h) », visible dans la section « Scheduled » de claude.ai/code/routines, `CRON_TZ=Europe/Paris 0 21 * * *`, modèle Sonnet 5.5, dépôt `nogro-data`, pousse directement sur `main` (testé le 2026-12-15, commit `87bd914`). Le prompt contient les règles de repas de l'utilisateur (issues du questionnaire) : le mettre à jour si le questionnaire change.
  - **Idées de repas et courses au fil de l'eau (depuis le 2026-12-15)** : le coach ne régénère plus tout. Il ajoute une idée pour chaque plat mangé sans équivalent (3 par soir au plus), complète seulement les catégories manquantes, ne supprime jamais une idée ni une ligne de courses existante (ajouts manuels compris), et n'ajoute aux courses que ce qu'exigent les nouvelles idées.
- Une ancienne tâche locale `nogro-coach-soir` existe, **en pause** (doublon de la tâche cloud). Ne pas la réactiver sans désactiver l'autre.
- Le coach consomme le quota de l'abonnement Pro. Pas d'accès API facturable pour l'instant.

## État

Fait :
- Séances (plan, séries, repos, chronomètre, RPE), historique, calendrier, radar de volume musculaire, PR, revue hebdomadaire, fiches d'exercices (free-exercise-db), mesures corporelles.
- Boucle coach par copier-coller (rapport de séance, import du plan).
- Synchro GitHub (repo privé).
- Idées de repas par copier-coller, favoris, liste de courses.
- Questionnaire repas (16 questions) qui alimente `food` ; journal de repas par photos envoyées dans le dépôt ; analyse et commentaire du jour par la tâche de 21 h.

## À faire (par priorité)

1. ~~Valider la boucle du soir avec de vraies photos~~ : **validé le 2026-12-15** (repas envoyé vers 20 h, estimé à 21 h). À surveiller : précision des estimations, ton des commentaires, conflits d'écriture entre l'app et le coach.
2. **Enveloppe Android avec Capacitor** : garder `app.js`, ajouter un plugin Health Connect.
   - **Règle absolue : la PWA reste compatible navigateur** tant que l'enveloppe Android n'est pas validée sur téléphone, et même après : tout appel natif passe par une couche qui retombe proprement (sans erreur) dans un navigateur ordinaire. Les fichiers de la racine restent la source unique ; le projet Capacitor vit dans `native/` et en copie les fichiers (aucune duplication à maintenir).
   - Étape 1 (faite le 2026-12-15) : enveloppe seule, identique à la PWA, APK debug compilé en ligne de commande et installé sur le téléphone (`app.nogro.coach`). Aucun changement fonctionnel. **Jalon 1 validé le 2026-12-15** : l'app tourne sur le téléphone, la caméra fonctionne, les marges de sécurité sont corrigées. La PWA navigateur reste la référence et reste fonctionnelle.
   - Étape 2 : plugin Health Connect (poids, fréquence cardiaque, séances), lecture après synchro, pas en direct. Pas d'API cloud Samsung Health publique, donc passer par Health Connect. À vérifier : plugin maintenu et compatible avec la version de Capacitor, ce que la montre y écrit réellement, droits demandés, stockage sécurisé du token GitHub.
   - **Vérification faite le 2026-12-15** : le plugin retenu est `@capgo/capacitor-health` 9.0.1 (MPL-2.0, peer `@capacitor/core ^9`, minSdk 26 / compileSdk 37 comme notre projet). Il lit le poids, le % de graisse, la fréquence cardiaque (`readSamples`) et les séances (`queryWorkouts`, Android inclus). `@capacitor/health-fitness` 2.0.0 (officiel) est écarté : il ne lit pas les séances sur Android. Les autres plugins Health Connect trouvés sont anciens ou peu maintenus.
   - Côté Samsung : la montre envoie à Samsung Health, qui synchronise vers Health Connect (séances, fréquence cardiaque, poids, graisse, métabolisme de base). Les données d'activité de type podomètre ne sont pas synchronisées. La fréquence cardiaque en continu de la montre n'est pas envoyée tout de suite (économie de batterie) ; les mesures manuelles le sont. Le rythme de synchro est imposé par Samsung. **À vérifier sur le téléphone** : les BPM d'une vraie séance arrivent-ils dans Health Connect, et quand ?
   - À vérifier techniquement : accès au plugin depuis `app.js` sans bundler (`Capacitor.Plugins.Health`) ; dans un navigateur, `window.Capacitor` est absent, donc tout reste masqué et sans erreur.
   - Étape 3 (codée le 2026-12-15, à valider sur le téléphone) : import automatique du poids et de la masse grasse (une mesure par jour, id `hcAAAA-MM-JJ`, une saisie manuelle du même jour prime, une mesure supprimée ne revient pas) ; résumé de BPM par séance (`hr` : moyenne, max, minutes par tranche de bpm, sur la fenêtre de la séance Nogro, ignoré sous 60 mesures, nouvelles tentatives pendant 3 jours puis `hrFinal`) ajouté au rapport de séance ; import activable par appareil (Profil, carte Santé), lecture seule. Le coach du soir lit `hr` dans `history`. Constat : le plugin renvoie les séances les plus anciennes en premier sur Android (suivre `anchor`) ; la montre n'enregistre des BPM denses qu'en mode exercice ; l'utilisateur oublie parfois d'arrêter ou de porter la montre, donc on se fie aux horaires Nogro.
   - Outils sur le PC de dev : Node.js LTS, JDK 21, SDK Android en ligne de commande (pas d'IDE) ; distribution par APK perso suffit. Procédure dans `native/README.md`. L'app native a son propre stockage : il faut y reconfigurer la synchro GitHub.
3. ~~Corriger une estimation depuis l'app~~ : abandonné (le coach estime mieux que l'utilisateur, la correction n'est pas utile).
4. ~~Commentaire du coach sur l'Accueil et résumé nutrition 7 jours dans Corps~~ : fait le 2026-12-15 (à valider sur le téléphone) (bilan de la veille, conseil du jour) et un résumé nutrition hebdomadaire dans Corps.
5. ~~Fiabiliser la fusion~~ : fait le 2026-12-15 (dates par section, voir plus bas).
6. ~~Liste de courses~~ : ajout manuel fait (onglet Courses) ; le coach conserve désormais toutes les lignes. (Le coach peut écrire des chaînes simples ou `{text, done}` : les deux sont acceptés.)
7. **Plus d'automatisation du côté sport** : le rapport de séance part tout seul vers le dépôt (déjà synchronisé), le coach du soir met à jour le plan ; supprimer le besoin du copier-coller dans le cas courant.

## Fait le 2026-12-15 (soir, à valider sur le téléphone)

- Accueil : après une séance du plan faite aujourd'hui, la tuile « Séance » devient « Séance faite » (le coach prépare la suite à 21 h).
- Rappel du soir : notification locale quotidienne à 21 h 20 (Profil, Application, Android seulement), plugin `@capacitor/local-notifications`.
- Code-barres : bouton « Scan » du Journal. Plugin `@capacitor-mlkit/barcode-scanning` (module Google, installé au premier scan), recherche Open Food Facts (seul le numéro est envoyé), quantité en grammes, ajout au journal avec `est` déjà rempli (le coach n'analyse que les entrées sans `est`). Saisie manuelle du numéro possible, y compris dans un navigateur.

## Widget repas Android (2027-01-02, à valider sur le téléphone)

- Widget d'écran d'accueil « Ajouter un repas » (`MealWidget.java`, `res/layout/widget_meal.xml`) : trois boutons, Photo, Texte, Scan. Il n'affiche aucune donnée et n'écrit rien lui-même : il ouvre l'app, et `app.js` ajoute l'entrée à `mealLog` par les fonctions du Journal.
- Lien avec `app.js` : plugin local `QuickAdd` (`QuickAddPlugin.java`, enregistré dans `MainActivity`), événement `quickAdd` avec `action` = `photo`, `text` ou `scan`. Dans un navigateur, le plugin est absent et rien ne se passe.
- La photo passe par la caméra du téléphone depuis le natif, car une page web ne peut pas ouvrir la caméra sans un tap dans la page. Elle attend dans le cache (`quick-meal.jpg`) : si Android ferme l'app derrière la caméra, elle est ajoutée au démarrage suivant.

## Fusion par section (2026-12-15)

- Chaque section remplacée en bloc (`profile`, `coachMemory`, `plan`, `food`, `meals`, `shopping`, `foodProfile`) a sa date dans `sectionAt` (ms epoch) dans `nogro-data.json`. À la fusion, la date la plus récente gagne section par section ; un fichier ancien sans `sectionAt` compte comme une seule date pour tout (`updatedAt`). Égalité : la version locale gagne.
- Le coach du soir doit mettre à jour `sectionAt[<section>]` pour chaque section qu'il modifie (et seulement celles-là), sinon l'app ignore ses changements. Son prompt le dit (étape 6).
- L'app récupère les données au retour au premier plan si la dernière synchro a plus d'1 minute.

## Idées (non décidées)

- BPM en direct pendant la séance via une app Wear OS dédiée (gros chantier, gain faible face à la synchro après coup).
- Bouton « analyser maintenant » (nécessite une clé API et un petit proxy pour ne pas stocker la clé sur le téléphone).
- Rappel de la pesée du matin et de la semaine type.
- Widget Android avec le plan du jour.
- Graphiques d'apport (kcal/protéines par jour) à côté de la courbe de poids.

## Points de vigilance

- Le token GitHub est sur le téléphone avec droit d'écriture sur `nogro-data` : fine-grained, un seul dépôt.
- `localStorage` limité (~5 Mo) : les images complètes ne restent que jusqu'à l'envoi.
- Un coach cloud qui écrit pendant que l'app écrit : toujours relire avant d'écrire, ne jamais `--force`, ne jamais supprimer d'entrées de `history`, `measurements`, `mealLog`.
- Les estimations de macros par photo sont approximatives : ne pas en tirer de conclusion sur un seul jour.
- Santé : le coach ne remplace pas un avis médical ; les alertes de santé vivent dans `coachMemory` (dépôt privé), jamais ici.
- Ce dépôt est public : n'y mettre aucune donnée personnelle (santé, poids, goûts détaillés, identifiants).

## Décisions prises

- Boucle coach via le dépôt plutôt que via l'API : gratuit avec l'abonnement Pro, pas de clé sur le téléphone.
- Tâche cloud plutôt que locale ou Raspberry Pi : tourne sans le PC ; un Pi resterait une option si le cloud devenait peu fiable.
- Capacitor plutôt qu'une app Android native réécrite : on réutilise tout le code existant.
