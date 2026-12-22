// ============================================================
// 最新版を取り込む（しっかりコースの自分専用アプリ用）
// GitHub の「Actions」→「最新版を取り込む」→「Run workflow」で動く。自動では動かない。
//
// ・配布元（UPSTREAM）の最新版を、この写しに取り込んで保存する → Cloudflare が自動で組み立て直す
// ・あなた専用の設定（アプリの名前・データベースと画像置き場の番号）は残す（wrangler.jsonc と package.json の name）
// ・.github フォルダ（この仕組みそのもの）は変えない
// ・中身を自分で直した形跡があるときは、上書きせずに止める（直した部分が消えないように）
// ・保存した投稿・記事は、あなたのデータベースにあるので、更新しても消えない
// ============================================================
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const UPSTREAM = process.env.UPSTREAM;
const ORIGINAL_REPO = process.env.ORIGINAL_REPO; // 例：tadao3086/iine-shiryoko-app
const KEEP = ['wrangler.jsonc', 'package.json', '.github'];
const FORCE = process.env.FORCE === 'true'; // 自分で直した部分を消してでも、最新版にする

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const gitOk = (...args) => {
  try {
    execFileSync('git', args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
const say = (m) => console.log(m);
const stop = (m) => {
  console.log(`::error::${m}`);
  process.exit(1);
};

if (!UPSTREAM) stop('配布元の住所（UPSTREAM）が設定されていません。');
if (ORIGINAL_REPO && process.env.GITHUB_REPOSITORY === ORIGINAL_REPO) {
  say('ここは配布元のリポジトリなので、何もしません。');
  process.exit(0);
}

git('fetch', '--quiet', '--depth=300', UPSTREAM, 'main');
const latest = git('rev-parse', 'FETCH_HEAD');

// package.json は name 以外が同じなら「同じ」とみなす
const pkgNoName = (text) => {
  const o = JSON.parse(text);
  delete o.name;
  return JSON.stringify(o);
};
const showAt = (rev, path) => {
  try {
    return git('show', `${rev}:${path}`);
  } catch {
    return null;
  }
};
const samePkg = (rev) => {
  const a = showAt(rev, 'package.json');
  const b = existsSync('package.json') ? readFileSync('package.json', 'utf8') : null;
  if (a === null || b === null) return a === b;
  try {
    return pkgNoName(a) === pkgNoName(b);
  } catch {
    return false;
  }
};
// その配布元の版と、あなた専用の設定以外が同じか
const sameAs = (rev) => gitOk('diff', '--quiet', rev, 'HEAD', '--', '.', ...KEEP.map((k) => `:(exclude)${k}`)) && samePkg(rev);

if (sameAs(latest)) {
  say('すでに最新版です。取り込むものはありません。');
  process.exit(0);
}
const history = git('rev-list', 'FETCH_HEAD').split('\n').filter(Boolean);
const base = FORCE ? latest : history.find((rev) => sameAs(rev));
if (!base)
  stop(
    'この写しには、配布元の版とちがう変更（自分で直した部分など）があるため、上書きせずに止めました。自分で直した部分が消えてもよいときは、もう一度「Run workflow」を押し、「自分で直した部分を消して最新版にする」にチェックを入れて実行してください。',
  );

// ---- 取り込む：あなた専用の設定は残し、それ以外を配布元の最新版にする ----
const myWrangler = existsSync('wrangler.jsonc') ? readFileSync('wrangler.jsonc', 'utf8') : null;
const myPkg = existsSync('package.json') ? JSON.parse(readFileSync('package.json', 'utf8')) : null;

// 配布元にないファイルを消す（.github と、あなた専用の設定は残す）
const upstreamFiles = new Set(git('ls-tree', '-r', '--name-only', latest).split('\n'));
for (const f of git('ls-files').split('\n').filter(Boolean)) {
  if (KEEP.some((k) => f === k || f.startsWith(`${k}/`))) continue;
  if (!upstreamFiles.has(f)) git('rm', '--quiet', '--', f);
}
git('checkout', latest, '--', '.', ...KEEP.map((k) => `:(exclude)${k}`));

// package.json：配布元の最新版に、あなたの name をのせる
const upPkgText = showAt(latest, 'package.json');
if (upPkgText) {
  const up = JSON.parse(upPkgText);
  if (myPkg?.name) up.name = myPkg.name;
  writeFileSync('package.json', JSON.stringify(up, null, 2) + '\n');
}

// wrangler.jsonc：配布元の最新版に、あなたのアプリの名前とデータベース（D1）の設定をのせる
const upWrangler = showAt(latest, 'wrangler.jsonc');
if (upWrangler && myWrangler) {
  let out = upWrangler;
  const myName = myWrangler.match(/"name"\s*:\s*"([^"]+)"/);
  if (myName) out = out.replace(/"name"\s*:\s*"[^"]+"/, `"name": "${myName[1]}"`);
  // D1・KV：binding ごとに、あなたの {...} をそのまま使う
  const objRe = /\{[^{}]*"binding"\s*:\s*"([^"]+)"[^{}]*\}/g;
  const mine = new Map();
  for (const m of myWrangler.matchAll(objRe)) if (/database_(id|name)|"id"/.test(m[0])) mine.set(m[1], m[0]);
  out = out.replace(objRe, (whole, binding) => (mine.has(binding) && binding !== 'ASSETS' ? mine.get(binding) : whole));
  writeFileSync('wrangler.jsonc', out.endsWith('\n') ? out : out + '\n');
}

git('add', '-A');
if (gitOk('diff', '--cached', '--quiet')) {
  say('すでに最新版です。取り込むものはありません。');
  process.exit(0);
}
let version = '';
try {
  version = JSON.parse(showAt(latest, 'release.json') ?? '{}').version ?? '';
} catch {
  /* 版の番号がなくても進める */
}
git('-c', 'user.name=update-bot', '-c', 'user.email=update-bot@users.noreply.github.com', 'commit', '--quiet', '-m', `最新版を取り込む${version ? `（${version}）` : ''}`);
git('push', '--quiet', 'origin', 'HEAD');
say(`最新版${version ? `（${version}）` : ''}を取り込みました。数分で Cloudflare が組み立て直し、アプリが新しくなります。`);
