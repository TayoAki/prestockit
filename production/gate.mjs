import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The production image starts closed. Keep the worker and Shopify routes
// offline until the merchant rollout is explicitly enabled.
export function closedServer(file) {
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE IF NOT EXISTS deployment_checks (id INTEGER PRIMARY KEY CHECK(id=1), started INTEGER NOT NULL)");
  db.prepare("INSERT OR REPLACE INTO deployment_checks VALUES (1, ?)").run(Date.now());
  const server = createServer((req,res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Robots-Tag','noindex');
    if (req.url === '/health' && ['GET','HEAD'].includes(req.method)) {
      try {
        if (db.prepare("SELECT started FROM deployment_checks WHERE id=1").get()?.started) {
          res.writeHead(200,{'Content-Type':'application/json'});
          return res.end(JSON.stringify({ok:1,merchantAccess:false}));
        }
      } catch {}
    }
    res.writeHead(503, {'Content-Type':'text/plain; charset=utf-8','Retry-After':'3600'});
    res.end('PreStockIt merchant access is closed.');
  });
  server.on('close',()=>db.close());
  return server;
}

if(import.meta.main){
  const env=process.env;
  if(env.NODE_ENV!=='production'||env.APP_URL!=='https://app.prestockit.com'||env.DB_PATH!=='/data/app.db'||
     env.RAILWAY_ENVIRONMENT_NAME!=='production'||env.RAILWAY_VOLUME_MOUNT_PATH!=='/data'||
     env.RAILWAY_SERVICE_NAME!=='prestockit-production') throw Error('Incorrect production target');
  if(env.MERCHANT_ACCESS==='enabled'){
    if(env.BETA_PLAN==='shopify-test'||env.SHOPIFY_APP_URL||!env.SHOPIFY_API_SECRET||!env.SHOPIFY_API_KEY||!env.DATA_KEY)
      throw Error('Production credentials and an eligible plan are required');
    const child=spawn(process.execPath,[fileURLToPath(new URL('./server.js',import.meta.url))],{stdio:'inherit'});
    for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>child.kill(signal));
    child.on('exit',code=>process.exit(code??1));
  }else{
    closedServer(env.DB_PATH).listen(Number(env.PORT||3000),'0.0.0.0');
  }
}
