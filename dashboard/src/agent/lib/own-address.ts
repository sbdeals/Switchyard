/**
 * Browsers send a cookie to every port of a host. Whoever opens Switchyard at
 * localhost would show their sign-in to each app that has a port of its own
 * there. So on its own computer Switchyard goes by a name that no app knows
 * (own-name.ts), and the sign-in is only kept there. Browsers look for every
 * name that ends in .localhost on their own computer. Other programs don't.
 */

const NAME = /^switchyard-[a-z2-7]{10}\.localhost$/;
const SHARED = /^(localhost|127\.0\.0\.1|\[::1\])$/;
/** The window of the desktop app shows nothing but Switchyard, at one address. */
export const DESKTOP = /Electron\//;
/** What a browser that signed in at localhost before keeps there. */
export const OWN_NAME_KEY = "switchyard-own-name";
/** With this at the end of its address, the sign-in page at localhost asks whoever comes from the own name, where nobody is signed in. */
export const STAY = "&stay=1";
const PROBE_MS = 1_500;

export const isOwnName = (name: string | null | undefined): boolean => NAME.test(name ?? "");

/** Where a browser shares its cookies with everything else on this computer. */
export const onThisComputer = ({ protocol, hostname }: { protocol: string; hostname: string }): boolean => protocol === "http:" && SHARED.test(hostname);

/** For programs, for links that are passed on, and for what is written down on paper. */
export const forPrograms = (address: string): string => address.replace(/^http:\/\/switchyard-[a-z2-7]{10}\.localhost(?=[:/?#]|$)/, "http://localhost");

const answers = (address: string): Promise<boolean> => new Promise((done) => {
  const picture = new Image();
  picture.onload = () => done(true);
  picture.onerror = () => done(false);
  picture.src = `${address}/favicon.ico`;
});

/** Some browsers never hear of a name that they don't find. A busy computer only takes its time, so that starts when it answers here. */
const opens = (address: string): Promise<boolean> => Promise.race([
  answers(address),
  answers(location.origin).then(() => new Promise<boolean>((done) => setTimeout(() => done(false), PROBE_MS))),
]);

/** The light or dark look, where the apps stand on the canvas, and so on: browsers keep that for each address. */
function arrangement(): string {
  const kept: Record<string, string> = {};
  for (let at = 0; at < localStorage.length; at++) {
    const key = localStorage.key(at)!;
    if (key.startsWith("switchyard") && key !== OWN_NAME_KEY) kept[key] = localStorage.getItem(key)!;
  }
  return `#moved=${encodeURIComponent(JSON.stringify(kept))}`;
}

/** After the password was right. The ticket makes the sign-in at the place where the browser goes with it. */
export async function goOn({ name, ticket }: { name: string; ticket: string }, next: string): Promise<void> {
  const own = `http://${name}${location.port && `:${location.port}`}`;
  const moves = location.protocol === "http:" && await opens(own);
  const target = new URL("/api/session/take", moves ? own : location.origin);
  target.searchParams.set("ticket", ticket);
  target.searchParams.set("next", next);
  // Without storage it asks for the password at localhost again next time.
  try {
    if (!moves) localStorage.removeItem(OWN_NAME_KEY);
    else {
      target.hash = arrangement();
      if (onThisComputer(location)) localStorage.setItem(OWN_NAME_KEY, name);
    }
  } catch { /* it still signs in */ }
  location.replace(target);
}

/** Once the sign-in page takes care of its form: from a reload or a bookmark, a browser gets to the own name again. */
export function stayedOnce(): void {
  const { pathname, search } = location;
  if (search.endsWith(STAY)) history.replaceState(null, "", pathname + search.slice(0, -STAY.length));
}

/**
 * On every page at localhost, before anything is shown: a browser that signed in here before goes on at the own name.
 * Any app here can put somebody else's sign-in at localhost.
 */
export const MOVE_SCRIPT = `(function(){try{
var l=location,k=${JSON.stringify(OWN_NAME_KEY)};
if(l.protocol!=="http:"||!${SHARED}.test(l.hostname)||${DESKTOP}.test(navigator.userAgent))return;
if(l.pathname==="/login"&&l.search.endsWith(${JSON.stringify(STAY)}))return;
var n=localStorage.getItem(k);if(!n||!${NAME}.test(n))return;
var e=document.documentElement,own="http://"+n+(l.port?":"+l.port:""),i=new Image(),here=new Image(),t;
function end(){clearTimeout(t);i.onload=i.onerror=here.onload=here.onerror=null}
function stay(){end();localStorage.removeItem(k);e.removeAttribute("data-moving")}
e.setAttribute("data-moving","");i.onerror=stay;i.onload=function(){end();l.replace(own+l.pathname+l.search)};i.src=own+"/favicon.ico";
here.onload=here.onerror=function(){t=setTimeout(stay,${PROBE_MS})};here.src="/favicon.ico"
}catch(_){}})()`;

/** On every page, before the look is chosen: unpacks what goOn() took along. What the own name knows already is newer. */
export const ARRANGEMENT_SCRIPT = `(function(){var l=location,h=l.hash;
if(h.slice(0,7)!=="#moved="||!${NAME}.test(l.hostname))return;
try{var o=JSON.parse(decodeURIComponent(h.slice(7)));
for(var k in o)if(k.slice(0,10)==="switchyard"&&k!==${JSON.stringify(OWN_NAME_KEY)}&&typeof o[k]==="string"&&localStorage.getItem(k)===null)localStorage.setItem(k,o[k])}catch(_){}
history.replaceState(null,"",l.pathname+l.search)})()`;
