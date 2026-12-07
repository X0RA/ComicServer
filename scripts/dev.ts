import { resolve } from 'node:path';
import { projectRoot } from '../src/server/paths';

const backend = Bun.spawn([process.execPath, '--watch', resolve(projectRoot, 'src/server/main.ts')], {
  cwd: projectRoot, env: { ...process.env, PORT: '3001' }, stdout: 'inherit', stderr: 'inherit',
});
const frontend = Bun.spawn([process.execPath, 'run', 'vite'], { cwd: projectRoot, stdout: 'inherit', stderr: 'inherit' });
const stop = () => { backend.kill(); frontend.kill(); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
await Promise.race([backend.exited, frontend.exited]);
stop();
