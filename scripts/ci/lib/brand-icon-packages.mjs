// The packages whose icons are vendor marks, for the rule `brand-icon-import-in-core` of
// scripts/ci/core-extension-border-gate.mjs (cinatra#4517). See the rule's section in
// docs/internals/contracts/core-extension-border.md.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** Packages that hold vendor marks and nothing else: every import of one is a vendor mark. */
const MARK_PACKAGES = ["@icons-pack/react-simple-icons", "simple-icons"];

/** The entry of react-icons that holds vendor marks and nothing else (Simple Icons). */
const MARK_ENTRIES = new Set(["react-icons/si"]);

/** The entries of react-icons that hold Font Awesome: brand icons beside generic ones. */
const FONT_AWESOME_ENTRIES = new Set(["react-icons/fa", "react-icons/fa6"]);

/** The entries in which no installed name is a mark (a test reads every one of their names), so also
 *  a namespace import of one of them passes. */
const MARK_FREE_ENTRIES = new Set(["react-icons/hi", "react-icons/hi2", "react-icons/wi"]);

/** An icon entry of react-icons; `react-icons/lib` holds the code the entries share, no icon. */
const isIconEntry = (specifier) => /^react-icons\/[a-z0-9]+$/.test(specifier) && specifier !== "react-icons/lib";

/** The company and product words: an icon of any react-icons entry whose name holds one is a vendor
 *  mark (the words of the name after the entry's prefix, one or several that stand together). The
 *  list is written by hand: company and product words of Font Awesome's brands, of Simple Icons and of
 *  the labelled icons that stand in icon names, and a few that those miss. A word that is above all an
 *  everyday one is not on it (box, line), nor a currency or a standard such as USB or bitcoin. */
export const BRAND_WORDS = new Set(`
4chan 500px 99designs accessibleicon accusoft acquisitionsincorporated acrobat adidas adn adobe adonisjs
adversal affiliatetheme airbnb airtable alexa algolia alibaba alibabacloud alipay aliwangwang aliyun amazon
amazonpay amd amex amilia android angellist angrycreative angular angularjs ansible antdesign anthropic
appcelerator apper appgallery apple applearcade appleinc applemusic applenews applepay applepodcasts appstore
aptana archlinux artstation aruba asana asymmetrik atlasian atlassian audible auth0 autoprefixer avianex aviato
aws azure badoo baidu bandcamp bandlab bard basecamp battlenet bbc behance bilibili bimobject binance bing
bintray bitbucket bity blackberry blacktie blogger bluesky bmw bootstrap bower bravereverse bugsense bulma
buromobelexperte buynlarge buysellads cadillac cakephp campaignmonitor canadianmapleleaf cashapp celluloid
centercode centos chanel chatgpt chrome chromecast cinema4d circleci cisco claude clojure cloud9 cloudflare
cloudlinux cloudscale cloudsmith cloudversify cmplid codeclimate codecov codeigniter codepen codesandbox
codespaces codiepie codrops coffeescript coinbase comedycentral confluence connectdevelop contao copilot coreos
cottonbureau cpanel cplusplus creativecommons criticalrole crowdfire crunchbase css3 cssdeck dailymotion dandd
danddbeyond dartlang dashcube databricks debian deezer delicious deliveroo deno dependabot deploydog designmodo
deskpro deviantart dhl diaspora digg digitalocean dinersclub dingding dingtalk discord discourse disqus django
dlang dochub docker dojo dolby dotnet douban draft2digital dreamweaver dribbble dropbox drupal dxc dyalog
earlybirds ebay edge edgelegacy elementor ello ember envato envira ericsson erlang etsy eventbrite evernote
expeditedssl extjs ezmeral facebook facebookmessenger fantasyflightgames fedex fediverse fedora feedly figma
filezilla firebase firefox firefoxbrowser fitbit fiverr flattr flickr flipboard flutter fontawesome fonticons
fortawesome fortnite forumbee foursqare foursquare framer freebsd freecodecamp friendica fsharp galacticrepublic
galacticsenate gatsby gatsbyjs gemini getpocket ggcircle github githubcopilot gitkraken gitlab gitter gmail
gnome gnu gofore golang goodreads google googleanalytics googlebigquery googlecardboard googlechrome googlecloud
googledrive googlefit googlehome googlemaps googlepay googlephotos googleplay googleplus googletasks
googlewallet grails grammarly graphql gratipay grav gravatar gremlin gripfire grommet groovy grunt guilded gulp
gumroad hackernews hackerrank hadoop hangouts harmonyos hashnode haskell hbo headlessui heroku hexo hips
hireahelper honourofkings hooli hornbill horton hotjar houzz hpe hpi html5 htmlfive hubot hubspot icomoon
iconjar icons8 illustrator imdb indesign indiehackers innosoft instagram instalod intellij intercom
internetexplorer invision ionic ioxhost itchio itunes java javascript jcb jediorder jekyll jenkins jira joget
joomla jquery jsfiddle juejin jxl kaggle kakao kakaotalk keybase keycdn kickstarter komodo korvue kotlin
krakenjs kubernetes lanyrd laravel lastfm lastpass leanpub leetcode lego letterboxd libreoffice lightroom
linkedin linktree linode linux livewire lyft magento mailchimp mailgun mandalorian mandriva mantine mastercard
mastodon materializecss maxcdn mcdonalds medapps medrt meetup megaport mendeley messenger meteorfull michelin
mickey microbit microblog microfocus microsoft mintbit mistral mixcloud mixpanel mixtral mizuni modernizr modx
mongodb mootools mozilla msql mysql nancy napster neos netbeans neteasecloudmusic netflix netlify netmagazine
nextcloud nextjs nginx nimblr nintendo nodejs nordvpn norton notion npm npmjs ns8 nutritionix nuxt nvidia
octoface octopusdeploy oculus odnoklassniki odysee office365 oldrepublic onedrive onenote onlyfans openai
openbase opencart opencollective openid openoffice openshift opensource opensuse openvpn opera oppo optinmonster
oracle orcid oreos osi outlook padlet page4 pagekit pagelines palfed pantone patreon paypal pennyarcade penpot
perbyte periscope perl perplexity pexels phabricator phoenixframework phoenixsquadron phonegap photoshop php
picsart piedpiper pintarest pinterest pix pixelfed pixiv planetscale playstation pnpm pokeball pokemon polkadot
postgresql powerpoint powershell printables prisma producthunt prolog pushbullet python qq quinscape quora
rackspace radixui raphael rasberry raspberrypi ravelry react reacteurope reactjs readme redbubble reddit redhat
redis redriver redux remixicon renren replit replyd requirejs researchgate revolut robinhood rocketchat rockrms
ror rproject ruby rust safari salesforce samsung samsungpay sass scala schlix screenpal scribd scriptcs
searchengin sellcast sellsy senchatouch serverless servicestack shareplay sharepoint sharethis shazam
shirtsinbulk shopee shopify shopware shutterstock signalmessenger simplybuilt sinaweibo sistrix sith sitrox
sizzlejs skyatlas skype slack slideshare smashingmagazine snapchat solaris soundcloud sourceforge sourcetree
spaceawesome speakap speakerdeck speedtest spotify springboot sqllite squarefontawesome squarefontawesomestroke
squarespace squarewebawesome squarewebawesomestroke stackexchange stackoverflow stackpath stackshare staylinked
steam stickermule storybook strava streamline stripe stubber studiovinari stumbleupon sublime sublimetext
substack supabase surfshark suse svelte swift symfony tailwindcss taobao teamspeak techcrunch telegram
tencentweibo terraform tesla tether themeco themeisle themify theredyeti thingiverse thinkpeaks tidal tiktok
tinder tmux toyota tradefederation travis trello tripadvisor tumblr turbolinux tux twilio twitch twitter
typescript typo3 uber ubisoft ubuntu uikit umbraco uniregistry unsplash untappd upwork userlane uservoice usps
ussunnah vaadin valorant venmo vercel viacoin viadeo viber vim vimeo vine vinted visa visualstudio vite vivaldi
vk vkontakte vlc vmware vnv volkswagen vsco vscode vue vuejs w3c walmart watchmanmonitoring waze webawesome
webflow webplatform wechat weebly weibo weixin whatsapp whmcs wikipedia windows wirsindhandwerk wix
wizardsofthecoast wodu wolfpackbattalion wordpress wpbeginner wpexplorer wpforms wpressr xbox xing xtwitter
yahoo yammer yandex yandexinternational yarn ycombinator yelp yeoman yii yoast youtube youtubekids yuque zalando
zapier zcool zend zhihu zulip
`.trim().split(/\s+/));

/** Icon names that are a vendor mark although their word is an everyday one, so not in BRAND_WORDS. */
export const MARK_NAMES = new Set(`
RiLineFill RiLineLine BsLine LiaLine AiFillSketchSquare AiFillSketchCircle AiOutlineSketch CgSketch LiaSketch
AiFillMediumSquare AiFillMediumCircle AiOutlineMedium BsMedium GrMedium RiMediumLine RiMediumFill BsMeta GrMeta
RiMetaLine RiMetaFill BsFillThreadsFill BsThreads BsThreadsFill GrThreads RiThreadsLine RiThreadsFill BsGit
DiGit ImGit BsUnity DiUnitySmall AiFillX AiOutlineX AiFillIeCircle AiFillIeSquare AiOutlineIe RiIeLine RiIeFill
DiIe FiPocket LuPocket GrPocket CgPocket CgAbstract CgLinear CgMaze CgStark CgSpectrum BsSignal GrZoom GrNode
GrJs GrHp RiDriveLine RiDriveFill RiFinderLine RiFinderFill RiSwitchLine RiSwitchFill RiMiniProgramLine
RiMiniProgramFill RiSpectrumLine RiSpectrumFill RiKickLine RiKickFill RiBlenderLine RiBlenderFill RiNumbersLine
RiNumbersFill RiPagesLine RiPagesFill RiKeynoteLine RiKeynoteFill ImFinder MdAdb MdOutlineAdb TiSocialTumbler
TiSocialTumblerCircular DiAsterisk DiAtom DiBackbone DiBrackets DiCoda DiComposer DiCssTricks DiDart DiDoctrine
DiEclipse DiGhost DiGhostSmall DiGo DiHtml53dEffects DiJsBadge DiLess DiMeteor DiSnapSvg DiSpark DiStylus
CgMonday MdPolymer MdOutlinePolymer
`.trim().split(/\s+/));

/** Icon names that draw a thing or a sign although they hold a word of BRAND_WORDS or the label Logo. */
export const DRAWING_NAMES = new Set(`
BiLogoBitcoin BiSolidUserVoice BiUserVoice BiWindows BsFiletypeJava BsFiletypePhp BsFiletypeSass CgReadme
FaAppleAlt FaAppleWhole FaFilePowerpoint FaRegFilePowerpoint FcCdLogo FcDvdLogo FcPhoneAndroid FcTabletAndroid
FcWiFiLogo GiAndroidMask GiAngularSpider GiAppleCore GiAppleMaggot GiAppleSeeds GiBadGnome GiBirdTwitter
GiCadillacHelm GiEdgeCrack GiEmberShot GiFedora GiGemini GiIonicColumn GiPeriscope GiRobinHoodHat GiShinyApple
GiSteam GiSteamBlast GiSteamLocomotive GiSydneyOperaHouse GiTesla GiTeslaCoil GiTeslaTurret GiThornyVine
GiVineFlower GiVineLeaf GiVineWhip GiYarn GoShareAndroid IoLogoBitcoin IoLogoClosedCaptioning IoLogoEuro
IoLogoGameControllerA IoLogoGameControllerB IoLogoNoSmoking IoLogoRss IoLogoUsd IoLogoWebComponent IoLogoYen
LiaAppleAltSolid LiaFilePowerpoint LiaFilePowerpointSolid LuApple MdChromeReaderMode MdDesktopWindows
MdFlipCameraAndroid MdLaptopWindows MdOutlineChromeReaderMode MdOutlineDesktopWindows MdOutlineFlipCameraAndroid
MdOutlineLaptopWindows MdOutlinePhoneAndroid MdOutlineTabletAndroid MdOutlineYoutubeSearchedFor MdPhoneAndroid
MdTabletAndroid MdYoutubeSearchedFor PiBowlSteam PiBowlSteamBold PiBowlSteamDuotone PiBowlSteamFill
PiBowlSteamLight PiBowlSteamThin PiFileVue PiFileVueBold PiFileVueDuotone PiFileVueFill PiFileVueLight
PiFileVueThin PiShuffleAngular PiShuffleAngularBold PiShuffleAngularDuotone PiShuffleAngularFill
PiShuffleAngularLight PiShuffleAngularThin PiYarn PiYarnBold PiYarnDuotone PiYarnFill PiYarnLight PiYarnThin
RiUserVoiceFill RiUserVoiceLine TbApple TbAppleFilled TbFileTypePhp TbFileTypeVue TbIroningSteam
TbIroningSteamFilled TbIroningSteamOff TbSteam TbZodiacGemini VscChromeClose VscChromeMaximize VscChromeMinimize
VscChromeRestore VscMultipleWindows
`.trim().split(/\s+/));

/** What a specifier names, or null when it is no brand icon package: `set`, the package or entry;
 *  `mark`, the one icon a per-icon path names (`<package>/icons/SiGithub.mjs`), else null; `mixed`,
 *  whether the set also holds generic icons. */
export function brandIconSource(specifier) {
  if (MARK_ENTRIES.has(specifier)) return { set: specifier, mark: null, mixed: false };
  if (isIconEntry(specifier)) return MARK_FREE_ENTRIES.has(specifier) ? null : { set: specifier, mark: null, mixed: true };
  const set = MARK_PACKAGES.find((p) => specifier === p || specifier.startsWith(`${p}/`));
  if (!set) return null;
  const icon = /^\/icons\/([^/]+?)(?:\.[a-z]+)?$/.exec(specifier.slice(set.length));
  return { set, mark: icon ? icon[1] : null, mixed: false };
}

/** The names up to the end of the first run of names that start with a digit. */
function leadingBlock(names) {
  const digit = (n) => /^Fa\d/.test(n);
  let end = names.findIndex(digit);
  while (end >= 0 && end < names.length && digit(names[end])) end += 1;
  return new Set(names.slice(0, Math.max(end, 0)));
}

/** The brand icons among `names`, the exports of a Font Awesome entry of react-icons in file order.
 *  react-icons writes the entry folder by folder: Font Awesome's `brands`, then `solid`, then
 *  `regular` (`FaReg...`), each from Z to A with the names that start with a digit last. So the
 *  brands are the names up to the end of the first run of names that start with a digit. The order is
 *  not a documented property of the package, so the result is checked against what the styles say of
 *  themselves, and a list that does not hold fails closed: Font Awesome draws no brand but its own
 *  logo in the regular style, so no other brand `FaX` has a `FaRegX`; well-known brands and generic
 *  icons stand on their own side; and a name that `otherNames`, the exports of the other Font Awesome
 *  entry, also has stands on the same side there. */
export function fontAwesomeBrands(names, entry, otherNames) {
  const brands = leadingBlock(names);
  const all = new Set(names);
  const others = new Set(otherNames);
  const otherBrands = leadingBlock(otherNames);
  const sound =
    names.every((n) => !others.has(n) || brands.has(n) === otherBrands.has(n)) &&
    [...brands].every((n) => n.startsWith("FaFontAwesome") || !all.has(n.replace(/^Fa/, "FaReg"))) &&
    ["FaAws", "FaGithub", "FaLinkedin", "FaWordpress", "FaYoutube"].every((n) => brands.has(n)) &&
    ["FaArrowRight", "FaUser", "FaCircle", "FaXRay"].every((n) => all.has(n) && !brands.has(n));
  if (!sound) {
    throw new Error(
      `[core-extension-border] the brand icons of ${entry} cannot be told from its generic ones (the order of the installed ` +
        "package changed) — the brand-icon-import-in-core rule fails closed; see scripts/ci/lib/brand-icon-packages.mjs",
    );
  }
  return brands;
}

/** The names a Font Awesome entry exports, in file order, from the type declarations of the installed
 *  react-icons, a dependency of the root package (no network). A package that is not installed fails
 *  closed. */
function installedNames(entry) {
  let text;
  try {
    text = readFileSync(join(REPO_ROOT, "node_modules", entry, "index.d.ts"), "utf8");
  } catch (e) {
    throw new Error(`[core-extension-border] ${entry} is not installed, so its brand icons cannot be read — failing closed (${e.message})`);
  }
  return [...text.matchAll(/^export declare const (\w+): IconType;/gm)].map((m) => m[1]);
}

const brandsByEntry = new Map();

/** The brand icons of one Font Awesome entry of the installed react-icons, checked against the other. */
export function installedFontAwesomeBrands(entry) {
  if (!brandsByEntry.has(entry)) {
    const [other] = [...FONT_AWESOME_ENTRIES].filter((e) => e !== entry);
    brandsByEntry.set(entry, fontAwesomeBrands(installedNames(entry), entry, installedNames(other)));
  }
  return brandsByEntry.get(entry);
}

/** The words of an icon name: `AiOutlineOpenAI` -> Ai, Outline, Open, AI. */
const wordsOf = (name) => name.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[0-9]+/g) ?? [];

/** Whether the icon name is a vendor mark, by the name alone: not in DRAWING_NAMES, and in MARK_NAMES,
 *  or labelled `Logo` or `Brand`, or holding a word of BRAND_WORDS. */
export function isBrandName(name) {
  if (DRAWING_NAMES.has(name)) return false;
  const words = wordsOf(name).slice(1);
  if (MARK_NAMES.has(name) || words.includes("Logo") || words.includes("Brand")) return true;
  const lower = words.map((w) => w.toLowerCase());
  return lower.some((_, i) => lower.slice(i).some((__, n) => BRAND_WORDS.has(lower.slice(i, i + n + 1).join(""))));
}

/** Whether the icon `name` of the react-icons entry `entry` is a vendor mark: in a Font Awesome entry
 *  one of Font Awesome's own brands, and in every entry a name isBrandName reads as one. */
export function installedBrandIcon(entry, name) {
  if (FONT_AWESOME_ENTRIES.has(entry) && installedFontAwesomeBrands(entry).has(name)) return true;
  // Line Awesome redraws Font Awesome under the same names, so there its brands are brands too.
  if (entry === "react-icons/lia" && [...FONT_AWESOME_ENTRIES].some((fa) => installedFontAwesomeBrands(fa).has(`Fa${name.slice(3)}`))) return !DRAWING_NAMES.has(name);
  return isBrandName(name);
}
