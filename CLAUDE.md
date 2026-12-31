# LoL Clip

Enregistreur et éditeur League of Legends (Tauri v2, Rust, TypeScript sans framework). L'utilisateur n'est pas développeur : réponds en français.

## Architecture : 4 modules
Il n'y a pas un dossier par module : le code est à plat dans `src/` et `src-tauri/src/`. La répartition se fait par fichier.

| Agent | Module | Fichiers principaux |
|---|---|---|
| `player` | Lecteur vidéo | zone lecteur de `src/main.ts`, `src/scrub.ts`, `clip.rs` |
| `editor` | Outil de montage | `src/editor.ts`, frise d'actions, `shorts.rs` |
| `presets` | Presets de montage | `src/montage.ts`, `src/montageui.ts`, `src/presetspage.ts` |
| `da` | Direction artistique / UI | `src/style.css`, `index.html`, `src/dialog.ts` |

La liste exacte est dans `.claude/agents/`.

## Réservé à l'agent principal (chef d'orchestre)
Lui seul modifie les contrats partagés entre lecteur, éditeur et presets :
- Types : `EdGame`, `Ctx`, `AutoMontage` (`editor.ts`) ; `MState`, `MEnv`, `MEvent`, `MResult`, `FxDefLite` (`montage.ts`) ; `MHost` (`montageui.ts`)
- Effets : `src/effects.ts` (catalogue `FXD`, bornes, courbes). Une formule change des deux côtés : `effects.ts` (aperçu) et `fx_chain` (`shorts.rs`, export). `FX_MAX` (Rust) ≥ `FX_CAP` (`montage.ts`)
- Types de la recette d'automatisation : `AutoRecipe`, `Look`, `Fallback` (`montage.ts`), `PresetsHost`, `Source` (`presetspage.ts`)
- Presets et montage auto : `src/presetstore.ts` (source unique), `src/autoassemble.ts` (clip + preset → plan, cache, choix du preset, pilote, contrôles, rapport), `src/renderqueue.ts` (file d'export, 1 ou 2 rendus), `src/batch.ts` (export groupé), `src/presetcode.ts` (code de preset `LCP1!…`)
- Génération par texte ou voix : `src/promptpreset.ts` (phrase → brouillon, règles et mots-clés, sans IA ni clé ; `validateDraft` avant tout enregistrement), `src/voice.ts` (dictée) ; champs d'ancrage de `FxRule` (`offsetMs`, `cooldownMs`, `priority`, `fallbackPolicy`)
- Replays en MP4 : `src-tauri/src/normalize.rs` (contrôle, conversion, archivage, registre), `src-tauri/src/import.rs`, `src/mp4.ts` (état affiché, `videoUrl`)
- Enregistreur manuel : `src-tauri/src/capture.rs`, `src-tauri/src/recorder/` (`audio.rs` mélangeur, `sources.rs` applications/fenêtres/écrans), `src/capture.ts` (types, état)
- Mode « Moments seulement » : `src-tauri/src/highlight.rs` (déclencheurs, fenêtres, `pending` → gardé / effacé), `src/highlights.ts` (types, textes)
- Sons : `src/switches.ts` (catalogue : une ligne par switch), `src/soundprefs.ts` (préférences, bornes, choix du son), `src-tauri/src/sounds.rs` (fichiers importés)
- Données et commandes : `src-tauri/src/models.rs`, `src-tauri/src/media.rs`, `src-tauri/src/main.rs`
- Raccourcis : `src/shortcuts.ts` (registre central, seule source des touches), `src/cmd.ts` (exécution), `src/keyhelp.ts` (aide)
- Modules communs : `src/clipplan.ts`, `labels.ts`, `prefs.ts`, `jobs.ts`, `cmd.ts`
- Tout le reste non attribué (enregistrement, bibliothèque, réglages, `main.ts` hors zone lecteur, configuration, `.github/`)

## Règles communes
- Aucune touche codée en dur : ajouter une ligne dans `shortcuts.ts`, puis brancher l'action avec `bindKeys`.
- Vidéos : une vidéo de la bibliothèque est toujours un `.mp4` (H.264 8 bits + AAC). Toute conversion passe par `normalize::make`, qui vérifie le résultat ; un MP4 conforme n'est jamais reconverti ; l'original va dans `originals/`, jamais supprimé sans l'accord de l'utilisateur.
- Adresse de lecture d'une vidéo : `videoUrl()` (`src/mp4.ts`), jamais `convertFileSrc` directement. Avant un calcul sur une vidéo : `mp4_ensure`.
- Moments : un clip n'est jamais effacé sans résultat connu (`fate`). Un nouveau déclencheur = une ligne dans `TRIGGERS` (Rust et TypeScript) et sa détection dans `signals`.
- Code de preset : `BASE` (`presetcode.ts`) est figée, un code déjà partagé doit toujours se lire. Changer le format = augmenter `CODE_VERSION`. Jamais de chemin de fichier ni d'identifiant dans un code.
- Export : une vidéo est écrite à part, vérifiée (`check_export`), puis nommée sans écraser. Préparer un lot (`prepareExport`) ne modifie ni les réglages ni les retouches de l'utilisateur.
- Son et image : ffmpeg ne doit jamais analyser le son brut (`RAW_NOW` dans `recorder/mod.rs`), sinon le son prend du retard sur l'image.
- Sons de clavier : seulement les touches tapées dans l'application. Jamais de lecture du clavier dans tout Windows, jamais de frappe enregistrée ni journalisée.
- Échelle de l'interface : passer par `commitScale` (`prefs.ts`), une fois le geste terminé, jamais pendant un glisser. Bornes dans `SCALE`, identiques côté Rust.
- Animations : toujours désactivées si `reducedMotion()` (`src/motion.ts`).
- Tests : `npm test` (dossier `src/tests/`) et `cargo test` dans `src-tauri/`.
- Montage auto : une mesure absente (son, rythme, plans) ne bloque jamais ; elle est remplacée et notée dans `report`. Sans pilote (`auto.pilot`), une recette est suivie à la lettre. Le pilote complète ou dose, il ne retire jamais un choix de l'utilisateur.
- Si un même preset donne un montage différent sur un même clip, augmenter `PIPELINE_VERSION` (`autoassemble.ts`).
- Tous les agents respectent les tokens et composants définis par `da`.
- Deux agents en parallèle ne touchent jamais aux mêmes fichiers.
- Aucune régression ; les projets, presets, raccourcis et réglages existants restent compatibles.
- Ne pas modifier `.github/`. Le build se fait sur GitHub ; l'utilisateur n'utilise pas de terminal.
