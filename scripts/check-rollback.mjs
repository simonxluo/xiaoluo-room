import {DatabaseSync} from 'node:sqlite';
import {checkRollback} from '../src/persistence/job-repository.mjs';

if(process.argv.length!==3)throw Error('usage: node scripts/check-rollback.mjs <queue.sqlite>');
const db=new DatabaseSync(process.argv[2],{readOnly:true});
try { checkRollback(db); }
finally { db.close(); }
