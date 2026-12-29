// Forces rare disk timings inside a daemon under test, so races that show up
// once in hundreds of runs happen every time. Each fault fires once.
import fsp from 'node:fs/promises';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function install({ slowFirstWriteOf, ms, emptyDuringReadOf } = {}) {
  const { writeFile, readFile } = fsp;

  if (slowFirstWriteOf !== undefined) {
    let done = false;
    fsp.writeFile = async (file, text, ...rest) => {
      if (done || text !== slowFirstWriteOf) return writeFile(file, text, ...rest);
      done = true;
      // Same steps as a real write, with a pause between emptying and filling.
      const handle = await fsp.open(file, 'w');
      console.log('slow write started');
      await sleep(ms);
      await handle.writeFile(text);
      await handle.close();
      console.log('slow write finished');
    };
  }

  if (emptyDuringReadOf !== undefined) {
    let done = false;
    fsp.readFile = async (file, ...rest) => {
      const real = await readFile(file, ...rest);
      // Reads that publish a save take no encoding; the check made before a write
      // does, and is not the one under test.
      if (done || rest.length || String(real) !== emptyDuringReadOf) return real;
      done = true;
      // An editor saves again at this exact moment: empty, then refill.
      await writeFile(file, '');
      const seen = await readFile(file, ...rest);
      setTimeout(() => writeFile(file, emptyDuringReadOf), 20);
      console.log('read an emptied file');
      return seen;
    };
  }
}
