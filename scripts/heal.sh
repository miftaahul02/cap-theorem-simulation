#!/bin/bash
# Menyembuhkan semua partisi di seluruh node (heal).
for port in 3001 3002 3003; do
  curl -s -X POST "http://localhost:${port}/heal" \
    -H "Content-Type: application/json" | python3 -m json.tool
done
echo ">> Semua partisi disembuhkan. Tunggu beberapa detik agar gossip/anti-entropy menyinkronkan data."
