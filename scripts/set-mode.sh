#!/bin/bash
# Pemakaian: ./scripts/set-mode.sh CP   atau   ./scripts/set-mode.sh AP
MODE=$1
if [[ "$MODE" != "CP" && "$MODE" != "AP" ]]; then
  echo "Mode harus CP atau AP"
  exit 1
fi

for port in 3001 3002 3003; do
  curl -s -X POST "http://localhost:${port}/mode" \
    -H "Content-Type: application/json" \
    -d "{\"mode\": \"${MODE}\"}" | python3 -m json.tool
done
echo ">> Semua node sekarang mode ${MODE}"
