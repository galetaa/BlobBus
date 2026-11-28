# Sourced only for an explicitly requested TLS test against this disposable cluster.
umask 077
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=BlobBus cloud test CA' \
  -keyout "$run_dir/ca.key" -out "$run_dir/ca.pem" >/dev/null 2>&1
openssl req -new -newkey rsa:2048 -nodes -subj '/CN=localhost' \
  -keyout "$run_dir/data/server.key" -out "$run_dir/server.csr" >/dev/null 2>&1
echo 'subjectAltName=DNS:localhost' >"$run_dir/server.ext"
openssl x509 -req -days 1 -in "$run_dir/server.csr" -CA "$run_dir/ca.pem" -CAkey "$run_dir/ca.key" \
  -CAcreateserial -extfile "$run_dir/server.ext" -out "$run_dir/data/server.crt" >/dev/null 2>&1
export PGPORT=$(node --input-type=module -e "import net from 'node:net'; const s=net.createServer(); s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")
listen_addresses=localhost
echo 'ssl=on' >> "$run_dir/data/postgresql.conf"
