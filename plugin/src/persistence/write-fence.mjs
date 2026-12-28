// Protect the live scheduler from accidental out-of-band SQL writes. The
// marker is visible only inside the current SQLite write transaction. This
// is an integrity check, not an OS boundary against a database administrator.
const tables=['jobs','roots','seen','submissions','job_access','job_limits','room_inbound','relay_jobs','room_chat','room_read_context'];
const mutations=['INSERT','UPDATE','DELETE'];
export function configureFence(db,enable){
  db.exec('CREATE TABLE IF NOT EXISTS room_write_scope(singleton INTEGER PRIMARY KEY CHECK(singleton=1))');
  db.exec('DELETE FROM room_write_scope');
  for(const table of tables)protectTable(db,table,enable);
}
export function protectTable(db,table,enable=true){
  if(!tables.includes(table))throw Error('unknown protected table');
  for(const op of mutations){
    const name='room_guard_'+table+'_'+op;
    db.exec(enable?`CREATE TRIGGER IF NOT EXISTS ${name} BEFORE ${op} ON ${table}
      WHEN NOT EXISTS (SELECT 1 FROM room_write_scope WHERE singleton=1)
      BEGIN SELECT RAISE(ABORT,'use the Room scheduler'); END`:`DROP TRIGGER IF EXISTS ${name}`);
  }
}
