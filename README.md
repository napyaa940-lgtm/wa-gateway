# CafeCrust WhatsApp gateway
Render: Web Service, build `npm ci`, start `npm start`, health check `/health`.
OTP sender: the same code with ROLE=otp, SERVER_ID=otp and OTP_SEND_TOKEN. It answers POST /send-otp?wait=ack and GET /get-status?jId= and takes no cafe bills.
Environment: SUPABASE_URL, SUPABASE_SERVICE_KEY, GATEWAY_KEY (same as the router), SESSION_KEY (32 bytes, base64; keep a copy, without it every cafe must scan again), SERVER_ID (s1, s2 …; one service per id, never two with the same id).
