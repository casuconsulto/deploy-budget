// paste module manifest (promotion, 2026-12-28): estate
// enumeration copy of casu-paste modules/paste/manifest.js
// operations — regenerate from there, do not drift by hand.
// host_dispatch: paste.casuconsulto.click routes here by
// manifest declaration (router slice 6), no router.json entry.
export default {
 "name": "paste",
 "isolation": "in-process",
 "cap_mb": 12,
 "strip_prefix": "/paste",
 "handler_style": "native",
 "entry": "/home/ubuntu/paste/modules/paste/index.js",
 "host_dispatch": true,
 "envs": {
  "prod": {
   "data_dir": "/home/ubuntu/paste/data",
   "secret_dir": "/home/ubuntu/paste/secrets",
   "env_file": "/home/ubuntu/paste/.env",
   "vars": {
    "PASTE_DB_PATH": "{data_dir}/paste.db",
    "PASTE_BASE_URL": "https://paste.casuconsulto.click",
    "DEPLOY_TOKEN_FILE": "/home/ubuntu/paste/.deploy-token"
   }
  }
 },
 "hosts": [
  "paste.casuconsulto.click"
 ],
 "paths": [
  "/",
  "/api/",
  "/api/pastes",
  "/documents",
  "/raw",
  "/healthz",
  "/auth/"
 ],
 "operations": [
  {
   "name": "paste.create",
   "tier": "write",
   "description": "Create a paste on paste.casuconsulto.click (dpaste dialect) and return its url + metadata — never the content back. content is utf-8 text up to 2mb; title up to 200 chars; lexer is a highlighting key from a fixed allowlist (unknown degrades to plain text, never an error); slug is an optional lowercase [a-z0-9][a-z0-9-]{2,63} alias in the same namespace as the generated 8-char base62 id (taken/reserved slug refused); expires is onetime|never|3600|86400|604800|2592000|7776000 seconds (omit = 90d default); burn=true purges after the first non-creator read. read is public by link — the unguessable url is the capability — so create only content oz asked to share or output too long for the channel. secret-shaped content (private keys, known token shapes) returns warnings and flags the paste for oz; it never blocks. ids/slugs are never reused, even after delete.",
   "cli": {
    "verb": [
     "paste",
     "create"
    ]
   },
   "api": {
    "method": "POST",
    "path": "/api/"
   },
   "surfaces": [
    "cli",
    "api",
    "mcp"
   ],
   "input_schema": {
    "type": "object",
    "properties": {
     "content": {
      "type": "string",
      "description": "paste body, utf-8 text, 2mb cap; never echoed back in the result",
      "x-cli": {
       "positional": 0
      }
     },
     "title": {
      "type": "string",
      "description": "optional title, up to 200 chars",
      "x-cli": {
       "flag": "--title"
      }
     },
     "lexer": {
      "type": "string",
      "description": "optional highlighting key (ruby, python, bash, ...); unknown degrades to plain text",
      "x-cli": {
       "flag": "--lexer"
      }
     },
     "slug": {
      "type": "string",
      "description": "optional custom slug, lowercase [a-z0-9][a-z0-9-]{2,63}, not reserved; omit for id form only",
      "x-cli": {
       "flag": "--slug"
      }
     },
     "expires": {
      "type": "string",
      "description": "optional expiry: onetime|never|3600|86400|604800|2592000|7776000 (seconds); omit = 90d",
      "x-cli": {
       "flag": "--expires"
      }
     },
     "burn": {
      "type": "boolean",
      "description": "optional burn-after-read: first non-creator read serves, then purges",
      "x-cli": {
       "flag": "--burn"
      }
     }
    },
    "required": [
     "content"
    ]
   },
   "result_schema": {
    "type": "object",
    "properties": {
     "id": {
      "type": "string"
     },
     "slug": {
      "type": "string"
     },
     "url": {
      "type": "string"
     },
     "raw_url": {
      "type": "string"
     },
     "lexer": {
      "type": "string"
     },
     "title": {
      "type": "string"
     },
     "expires_at": {
      "type": "string"
     },
     "warnings": {
      "type": "array"
     }
    }
   }
  },
  {
   "name": "paste.list",
   "tier": "operator",
   "description": "List pastes, metadata only: id, slug, title, language, created/expires, burn, disabled/deleted state, creator, view count, secret_flag — never a body. operator tier (manage scope); a create-only token (tcpbot's) cannot list. newest first, up to 200. read-only.",
   "cli": {
    "verb": [
     "paste",
     "list"
    ]
   },
   "api": {
    "method": "GET",
    "path": "/api/pastes"
   },
   "surfaces": [
    "cli",
    "api",
    "mcp"
   ],
   "input_schema": {
    "type": "object",
    "properties": {},
    "required": []
   },
   "result_schema": {
    "type": "object",
    "properties": {
     "pastes": {
      "type": "array"
     },
     "count": {
      "type": "integer"
     }
    }
   }
  },
  {
   "name": "paste.disable",
   "tier": "operator",
   "description": "Disable a paste by id or slug: reads serve 410, the tombstone keeps the id/slug namespace honest (never reused). operator tier (manage scope). use when a paste should stop resolving but the record should stay named.",
   "cli": {
    "verb": [
     "paste",
     "disable"
    ]
   },
   "api": {
    "method": "PATCH",
    "path": "/api/pastes/<id>"
   },
   "surfaces": [
    "cli",
    "api",
    "mcp"
   ],
   "input_schema": {
    "type": "object",
    "properties": {
     "id": {
      "type": "string",
      "description": "paste id or slug to disable",
      "x-cli": {
       "positional": 0
      }
     }
    },
    "required": [
     "id"
    ]
   },
   "result_schema": {
    "type": "object",
    "properties": {
     "id": {
      "type": "string"
     },
     "disabled": {
      "type": "boolean"
     }
    }
   }
  },
  {
   "name": "paste.delete",
   "tier": "operator",
   "description": "Delete a paste by id or slug: body purged, tombstone kept, id/slug never reused, reads serve 410. operator tier (manage scope). destructive and not undoable — disable instead when the record should stay readable to oz.",
   "cli": {
    "verb": [
     "paste",
     "delete"
    ]
   },
   "api": {
    "method": "DELETE",
    "path": "/api/pastes/<id>"
   },
   "surfaces": [
    "cli",
    "api",
    "mcp"
   ],
   "input_schema": {
    "type": "object",
    "properties": {
     "id": {
      "type": "string",
      "description": "paste id or slug to delete (body purged)",
      "x-cli": {
       "positional": 0
      }
     }
    },
    "required": [
     "id"
    ]
   },
   "result_schema": {
    "type": "object",
    "properties": {
     "id": {
      "type": "string"
     },
     "deleted": {
      "type": "boolean"
     }
    }
   }
  },
  {
   "name": "paste.doctor",
   "tier": "read",
   "description": "Paste service doctor: healthz reachable, token presence (never the value) and validity against the manage list, expiry/burn counts, secret-flagged pastes named by id. read-only. cli+api only — not an mcp tool.",
   "cli": {
    "verb": [
     "paste",
     "doctor"
    ]
   },
   "api": {
    "method": "GET",
    "path": "/healthz"
   },
   "surfaces": [
    "cli",
    "api"
   ],
   "input_schema": {
    "type": "object",
    "properties": {},
    "required": []
   },
   "result_schema": {
    "type": "object",
    "properties": {
     "ok": {
      "type": "boolean"
     },
     "flags": {
      "type": "array"
     },
     "token_present": {
      "type": "boolean"
     }
    }
   }
  }
 ],
 "env_needs": [
  {
   "name": "AUTH_CLIENT_PASTE_SECRET",
   "secret": true,
   "required": true,
   "source": "env_file"
  },
  {
   "name": "PASTE_DB_PATH",
   "secret": false,
   "required": true,
   "source": "vars"
  },
  {
   "name": "PASTE_BASE_URL",
   "secret": false,
   "required": true,
   "source": "vars"
  },
  {
   "name": "DEPLOY_TOKEN_FILE",
   "secret": false,
   "required": true,
   "source": "vars"
  }
 ],
 "store": { "db": "{data_dir}/paste.db", "tables": [
   { "name": "pastes", "writable": true },
   { "name": "api_tokens", "writable": false } ] },
 "admin": { "extension": "paste/admin.js" },
 "pinned_envs": [],
 "streaming_paths": [],
 "notes": "casu-paste module (dpaste dialect native, hastebin/ix shims, burn, scoped tokens; unified-auth oidc web login, paste:pastes:create/manage); code tree /home/ubuntu/paste synced from casu-paste repo, entry there like casu/aohell. prod env only; preview refusal is honest (no preview paste store)."
};
