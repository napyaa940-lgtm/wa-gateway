# CafeCrust WhatsApp gateway
Render: Web Service, build `npm ci`, start `npm start`, health check `/health`.
Environment: SUPABASE_URL, SUPABASE_SERVICE_KEY, GATEWAY_KEY (same as the router), SESSION_KEY (32 bytes, base64; keep a copy, without it every cafe must scan again), SERVER_ID (s1, s2 …; one service per id, never two with the same id).
