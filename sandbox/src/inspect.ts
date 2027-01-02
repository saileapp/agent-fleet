import type { Machine } from "./provider.ts";

// Read beneath the checkout by directory descriptor. A link swapped in
// while navigating must never resolve into the account home next door.
const reader = String.raw`
import sys, os, json, stat, subprocess, itertools
flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
def visible(name):
    name = name.lower()
    return name not in ('', '.', '..', '.git', '.env', '.npmrc', '.ssh') and not name.startswith('.env.') and not name.endswith(('.key','.pem'))
def limited(source):
    data = source.read(32769)
    if b'\x00' in data:
        raise ValueError()
    return dict(text=data[:32768].decode('utf-8',errors='replace'), more=len(data)>32768)
def read():
    fd = os.open('/var/tmp/fleet/work', flags | os.O_DIRECTORY)
    if sys.argv[1] == 'changes':
        os.fchdir(fd)
        git = ['git','-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null','--no-pager']
        env = dict(PATH='/usr/bin:/bin:/usr/local/bin',HOME='/nonexistent',GIT_OPTIONAL_LOCKS='0',GIT_CONFIG_NOSYSTEM='1',GIT_TERMINAL_PROMPT='0')
        with subprocess.Popen(git+['diff','--no-ext-diff','--no-textconv','--no-color','HEAD','--','.',':(exclude,glob,icase)**/.env*',':(exclude,glob,icase)**/*.pem',':(exclude,glob,icase)**/*.key',':(exclude,glob,icase)**/.npmrc',':(exclude,glob,icase)**/.ssh/**'],env=env,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL) as p:
            result = limited(p.stdout)
            if result['more']:
                p.kill()
            elif p.wait() != 0:
                raise ValueError()
            return result
    for name in json.loads(sys.argv[2]):
        if not visible(name) or '/' in name:
            raise ValueError()
        fd = os.open(name,flags,dir_fd=fd)
    if stat.S_ISDIR(os.fstat(fd).st_mode):
        with os.scandir(fd) as it:
            rows = list(itertools.islice((dict(name=e.name,folder=e.is_dir(follow_symlinks=False)) for e in it if visible(e.name) and (e.is_dir(follow_symlinks=False) or e.is_file(follow_symlinks=False))),201))
            return dict(entries=sorted(rows[:200],key=lambda e:(not e['folder'],e['name'])),more=len(rows)>200)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        raise ValueError()
    with os.fdopen(fd,'rb') as f:
        return limited(f)
print(json.dumps(read()))
`;

export async function inspect(machine: Machine, view: unknown, path: unknown) {
  if ((view !== "files" && view !== "changes") || !Array.isArray(path) || path.length > 32 ||
    path.some(n => typeof n !== "string" || n.length > 255 || !n || /[\/\0]/.test(n) || n === "." || n === ".." || n === ".git")) {
    throw Error("Invalid inspection");
  }
  const result = await machine.run({argv:["/usr/bin/env","-i","PATH=/usr/bin:/bin:/usr/local/bin","python3","-I","-S","-c",reader,view,JSON.stringify(path)], seconds:8});
  if (result.exit || result.output.length > 260000) throw Error("Read unavailable");
  const page = JSON.parse(result.output);
  if (page && typeof page.more === "boolean" && (typeof page.text === "string" ||
    (Array.isArray(page.entries) && page.entries.every((e: {name: string; folder: boolean}) =>
      typeof e.name === "string" && typeof e.folder === "boolean")))) return page;
  throw Error("Invalid response");
}
