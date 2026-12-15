# Nogro

Minimal workout log (PWA) with a copy-paste loop to an LLM coach.

- No build step, no dependencies: plain HTML/CSS/JS.
- Data stays in `localStorage` on the phone. Use *Profil & sauvegarde → Exporter* for backups.
- Coach loop: finish session → copy report → paste in Claude → paste reply back → *Importer*.

## Deploy (GitHub Pages)

```sh
git init && git add . && git commit -m "feat: initial workout log PWA"
git branch -M main
git remote add origin git@github.com:<user>/nogro-app.git
git push -u origin main
```

Then on GitHub: *Settings → Pages → Source: Deploy from a branch → main / (root)*.
App URL: `https://<user>.github.io/nogro-app/`. On Android Chrome: menu → *Installer l'application*.

The app repo must be **public**: GitHub Pages on a private repo needs a paid plan. It holds no personal data.

## Data sync (GitHub, private repo)

1. Create a second, **private** repo, e.g. `nogro-data` (empty is fine).
2. GitHub → Settings → Developer settings → Fine-grained tokens → Generate:
   repository access *Only select repositories* → `nogro-data`; permission *Contents: Read and write*.
3. In the app: *Profil & sauvegarde → Synchro GitHub*, fill owner / repo / token.

The app syncs `nogro-data.json` after each change, on start, and when back online.
Sessions merge as a union by id (deletions kept as tombstones); profile and plan come from the newer side.
The session in progress stays local. The token is stored on the phone, outside the backup export.

## Evening coach run (data contract)

Meal photos are uploaded by the app to the data repo as `photos/YYYY-MM-DD/<id>.jpg` (max 1280 px). Each photo has an entry in `mealLog` inside `nogro-data.json`:

```json
{ "id": "fmxozt35n", "date": "2026-12-15", "time": "18:45", "createdAt": "...", "note": "optional user hint", "photo": "photos/2026-12-15/fmxozt35n.jpg", "uploaded": true }
```

The nightly run (about 21:00) reads the JSON and the photos, then writes back to the same file:

- on every `mealLog` entry without `est`: `"est": { "name": "Poulet riz", "kcal": 720, "protein": 52, "carbs": 85, "fat": 14, "comment": "optional" }` (estimates, numbers only);
- `dayNotes["YYYY-MM-DD"]`: a short comment on that day's nutrition;
- `meals` and `shopping`: new meal suggestions (same shape as the meal-idea import; keep `fav: true` entries);
  `shopping` is a list of strings or of `{text, done}` objects (the app accepts both);
- `plan` / `coachMemory` as before, after reviewing the day's session;
- always bump `updatedAt` (epoch ms), otherwise the app keeps its local copy of profile, plan and meals.

Never delete `mealLog` entries: the app merges them by id, and an entry with `est` wins over a pending one.

## Exercise database

Exercise sheets (photos, muscles, instructions) come from [free-exercise-db](https://github.com/yuhonas/free-exercise-db) (public domain), pinned to a commit and loaded from jsDelivr on demand. The service worker caches viewed sheets for offline use. The link between an exercise name and a database entry is chosen once by the user and synced.

## Updating

Bump `CACHE` in `sw.js` on every deploy, otherwise phones keep the old cached version.

## Run locally

```sh
python3 -m http.server 8000
```
