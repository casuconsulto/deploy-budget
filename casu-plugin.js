/** vendored casu plug-in for deploy-budget + blog-shell + aohell-shell + tunes-shell: declares local facts only; casu declares policy/gates. generated 2026-12-20 from deploy-budget registry + repo listing (doctor debt batch); type is casu inference, correct it here if wrong. */
export default {
  "project": "deploy-budget",
  "projects": [
    "deploy-budget",
    "blog-shell",
    "aohell-shell",
    "tunes-shell"
  ],
  "type": "system",
  "tier": "personal-canonical",
  "traits": [],
  "workpaths": [
    "doctor-core",
    "deploy-routes"
  ],
  "kb": [
    "deploy",
    "manifest",
    "vercel-exit"
  ],
  "doctorChecks": [
    "index",
    "docs",
    "tests",
    "plugin",
    "git-enrollment",
    "discord-git-logging"
  ],
  "locations": {
    "index": "index.md",
    "plugin": "casu-plugin.js",
    "readme": "README.md",
    "docs": "docs/",
    "tests": "tests/"
  },
  "hosts": {
    "deploy-budget": {
      "canonical": "api.casuconsulto.click",
      "preview": "budget.preview.casuconsulto.click"
    },
    "blog-shell": {
      "canonical": "blog.casuconsulto.click",
      "preview": "blog-shell.preview.casuconsulto.click"
    },
    "aohell-shell": {
      "canonical": "aohell.casuconsulto.click",
      "preview": "aohell-shell.preview.casuconsulto.click"
    },
    "tunes-shell": {
      "canonical": "tunes.casuconsulto.click",
      "preview": "tunes-shell.preview.casuconsulto.click"
    }
  },
  "channels": [
    "service"
  ],
  "preview_mode": "manual",
  "rollback": "casu deploy rollback <project> preview (previous known-good, new token); canonical: switch back / previous bundle (casu kb rollback)"
};
