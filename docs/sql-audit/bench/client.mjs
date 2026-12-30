// Generate a private client only for the benchmark. No connection or project client overwrite.
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
const dir='node_modules/.cache/remix-sqlperf';
fs.mkdirSync(dir,{recursive:true});
fs.writeFileSync(dir+'/schema.prisma',fs.readFileSync('prisma/schema.prisma','utf8').replace('provider = "prisma-client-js"','provider = "prisma-client-js"\n  output = "./client"'));
execFileSync('node_modules/.bin/prisma',['generate','--schema',dir+'/schema.prisma'],{env:{...process.env,DOTENV_CONFIG_PATH:'/dev/null',DATABASE_URL:'postgresql://localhost:1/unused',PRISMA_GENERATE_SKIP_AUTOINSTALL:'1',CHECKPOINT_DISABLE:'1'},stdio:'inherit'});
