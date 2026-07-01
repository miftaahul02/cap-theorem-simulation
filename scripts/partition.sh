#!/bin/bash
# Memutus node3 dari node1 & node2 (dan sebaliknya) secara simetris,
# supaya simulasi partisi terasa nyata di kedua sisi.
#
# Pemakaian: ./scripts/partition.sh node3 node1,node2

set -e
ISOLATED=$1        # node yang diisolasi, mis: node3
OTHERS=$2           # node lain yang masih saling terhubung, mis: node1,node2

declare -A PORTS=( ["node1"]=3001 ["node2"]=3002 ["node3"]=3003 )

isolate_port=${PORTS[$ISOLATED]}

IFS=',' read -ra OTHER_ARR <<< "$OTHERS"

echo ">> Memblokir $ISOLATED dari sisi node-node lain..."
for other in "${OTHER_ARR[@]}"; do
  port=${PORTS[$other]}
  curl -s -X POST "http://localhost:${port}/partition" \
    -H "Content-Type: application/json" \
    -d "{\"block\": [\"$ISOLATED\"]}" | python3 -m json.tool
done

echo ">> Memblokir node-node lain dari sisi $ISOLATED..."
others_json=$(printf '"%s",' "${OTHER_ARR[@]}")
others_json="[${others_json%,}]"
curl -s -X POST "http://localhost:${isolate_port}/partition" \
  -H "Content-Type: application/json" \
  -d "{\"block\": ${others_json}}" | python3 -m json.tool

echo ">> Partisi aktif: $ISOLATED terisolasi dari ${OTHERS}"
