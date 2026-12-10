# CloudKitchen ONE: what the PC migration missed

Date: 2026-11-29. Package checked: `delta-20261127-131446`.
Old root: `C:\Users\Win10\Desktop\Projects\Company\PrinceITS\CloudKitchen`.
This file contains no secrets. Keep it that way: list file names only, never values.

## Arrived

- Umbrella repo (72 commits), uncommitted edits, `.claude/`, documents, site-visit audio, Claude memory.
- Root `.env.paris` and `.env.paris.direct`.
- The app repos on the new PC are GitHub clones, clean and equal to `origin/main` on 2026-11-29:
  backend `4d52c86`, frontend `fe11a48`.

## Missing

| Item | Old location (relative to the old root) | Why it matters |
|---|---|---|
| Backend env file | `ckitchen_backend/.env` | The backend cannot run locally without it. |
| Frontend env file, if one existed | `ckitchen_frontend/.env*` | API URL and sign-in settings. |
| Unpushed app commits, stashes, uncommitted and untracked files, if any | `ckitchen_backend/`, `ckitchen_frontend/` | They exist only on the old PC. Nothing on the new PC can show whether there are any. |
| Knowledge graph | `ckitchen_backend/graphify-out/` | Can be rebuilt. |
| MCP config | `.mcp.json` | Only `.mcp.json.bak` was in the package. Can be recreated. |

## Cause

`find_repos` in `migrate.py` stops descending at the first `.git` it meets. The umbrella folder has a `.git`, so
`ckitchen_backend/` and `ckitchen_frontend/` inside it were never scanned. The umbrella's `.gitignore` also ignores
both folders, so its own file listing did not carry their contents. Reproduced on 2026-11-29: with two repos nested
inside a third, `find_repos` returns only the outer one.

The export still reported `mismatch: 0`, because that check covers only files it decided to pack.
Any other project with a repo nested inside a repo is affected the same way.

## To do on the old PC, before it is wiped

1. In `ckitchen_backend/` and again in `ckitchen_frontend/`, run and keep the output:

   ```
   git status -sb
   git stash list
   git log --branches --not --remotes --oneline
   git worktree list
   git ls-files --others --ignored --exclude-standard --directory
   ```

2. Push unpushed branches after a secret check (the GitHub repos are public), or carry them as a git bundle.
   Stashes and uncommitted work need their own commit or patch first.
3. Copy the env files, `.mcp.json` and any other secret over the encrypted channel only, never through GitHub.
4. Fix `find_repos` to keep descending after it finds a repo, and make the export fail when a nested repo is not
   covered. Then re-export every project that has nested repos.

## To do on the new PC

1. Put the files at `backend/` and `frontend/`. The folders are renamed here from `ckitchen_backend/` and
   `ckitchen_frontend/`.
2. Run `npm install` in both folders.
3. Check which database `backend/.env` points to before running anything. Project notes say the old one targeted a
   hosted production or former-production database. Use a local database for development and tests.
