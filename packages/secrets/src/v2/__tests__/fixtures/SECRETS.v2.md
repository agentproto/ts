---
schema: secrets/v2
egressPolicy:
  unknownHosts: closed
  allowHosts: ["registry.npmjs.org"]
  sessionTtl: 1h
secrets:
  - slug: anthropic-api-key
    name: "Anthropic API"
    description: "Profil de registre « anthropic » : inférence : POST /v1/… autorisé (sinon rien ne marche) ; PUT/PATCH/DELETE refusés sans --allow-write ; --read-only = GET/HEAD seuls"
    kind: opaque
    egress:
      profile: anthropic
      mode: inject
      origins: ["https://api.anthropic.com"]
      methods: ["GET", "HEAD", "POST"]
      paths: ["/v1/"]
      locations: [{in: header, name: x-api-key, scheme: raw}]
      fake:
        form: format-preserving
        env: ANTHROPIC_API_KEY
        prefixes: ["sk-ant-api03-", "sk-ant-"]
      approval: {extend: human}
  - slug: openai-api-key
    name: "OpenAI API"
    description: "Profil de registre « openai » : inférence : POST /v1/… autorisé ; PUT/PATCH/DELETE refusés sans --allow-write ; --read-only = GET/HEAD seuls"
    kind: opaque
    egress:
      profile: openai
      mode: inject
      origins: ["https://api.openai.com"]
      methods: ["GET", "HEAD", "POST"]
      paths: ["/v1/"]
      locations: [{in: header, name: authorization, scheme: bearer}]
      fake:
        form: format-preserving
        env: OPENAI_API_KEY
        prefixes: ["sk-proj-", "sk-svcacct-", "sk-"]
      approval: {extend: human}
  - slug: github-api-key
    name: "GitHub REST API"
    description: "Profil de registre « github » : lecture seule (GET/HEAD) ; --allow-write pour créer issues, PR, etc."
    kind: opaque
    egress:
      profile: github
      mode: inject
      origins: ["https://api.github.com"]
      methods: ["GET", "HEAD"]
      locations: [{in: header, name: authorization, scheme: bearer}]
      fake:
        form: format-preserving
        env: GITHUB_TOKEN
        prefixes: ["github_pat_", "ghp_", "gho_", "ghs_"]
      approval: {extend: human}
  - slug: qonto-api-key
    name: "Qonto API (tierce partie)"
    description: "Profil de registre « qonto » : GET seul sur /v2/ ; en-tête « Authorization: <login>:<clé> » : l'agent envoie <login>:$QONTO_API_KEY (login public, --user LOGIN pour l'imposer) ; stdin = la cl"
    kind: opaque
    egress:
      profile: qonto
      mode: inject
      origins: ["https://thirdparty.qonto.com"]
      methods: ["GET"]
      paths: ["/v2/"]
      locations: [{in: header, name: authorization, scheme: userraw}]
      fake:
        form: format-preserving
        env: QONTO_API_KEY
      approval: {extend: human}
  - slug: stripe-api-key
    name: "Stripe API"
    description: "Profil de registre « stripe » : lecture seule (GET/HEAD) ; --allow-write pour créer/modifier des objets (paiements !)"
    kind: opaque
    egress:
      profile: stripe
      mode: inject
      origins: ["https://api.stripe.com"]
      methods: ["GET", "HEAD"]
      locations: [{in: header, name: authorization, scheme: bearer}]
      fake:
        form: format-preserving
        env: STRIPE_API_KEY
        prefixes: ["sk_live_", "sk_test_", "rk_live_", "rk_test_"]
      approval: {extend: human}
  - slug: fireworks-api-key
    name: "Fireworks AI"
    description: "Profil de registre « fireworks » : inférence : POST /inference/v1/… autorisé ; --read-only = GET/HEAD seuls"
    kind: opaque
    egress:
      profile: fireworks
      mode: inject
      origins: ["https://api.fireworks.ai"]
      methods: ["GET", "HEAD", "POST"]
      paths: ["/inference/v1/", "/v1/"]
      locations: [{in: header, name: authorization, scheme: bearer}]
      fake:
        form: format-preserving
        env: FIREWORKS_API_KEY
        prefixes: ["fw_"]
      approval: {extend: human}
  - slug: ovh-api-key
    name: "OVH API (signature $1$)"
    description: "Profil de registre « ovh » : le courtier recalcule X-Ovh-Signature ($1$ + SHA-1) avec les vraies clés ; l'agent ne voit que de faux AK/AS/CK ; GET seul par défaut ; stdin : 3 lignes AK, AS,"
    kind: composite
    egress:
      profile: ovh
      mode: sign
      origins: ["https://eu.api.ovh.com"]
      methods: ["GET"]
      paths: ["/1.0/", "/v1/", "/v2/"]
      sign: ovh-1
      parts:
        - {name: application_key, env: OVH_APPLICATION_KEY}
        - {name: application_secret, env: OVH_APPLICATION_SECRET}
        - {name: consumer_key, env: OVH_CONSUMER_KEY}
      approval: {extend: human}
  - slug: aws-main
    name: "AWS Signature V4"
    description: "Profil de registre « aws » : le courtier recalcule la signature SigV4 (HMAC-SHA256) avec la vraie clé ; l'agent signe avec de fausses clés ; GET/HEAD par défaut (--allow-write ou --method P"
    kind: composite
    egress:
      profile: aws
      mode: sign
      origins: ["https://*.amazonaws.com"]
      methods: ["GET", "HEAD"]
      sign: aws-sigv4
      parts:
        - {name: access_key_id, env: AWS_ACCESS_KEY_ID, fakePrefix: AKIA}
        - {name: secret_access_key, env: AWS_SECRET_ACCESS_KEY}
        - {name: session_token, env: AWS_SESSION_TOKEN, optional: true}
      approval: {extend: human}
---

# Exemple secrets/v2

Generated from the broker profile catalogue: every entry is a profile exercised against a real service.
