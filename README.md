# Classroom Hub (prototype)

A teacher dashboard that shows, at a glance, whether each pupil's Amazon Fire
tablet is **on task**, and lets the teacher send links to the class.

One hub can serve **several schools**. Each school has its own school code,
teacher password, tablets and saved setups, and never sees another school's.

Tablets are **shared and numbered**. Each lesson, the teacher shows a
**join code**, and pupils type it into the Classroom Hub app with their
first name and surname initial (e.g. "Amy K"). Several lessons can run at once.

> **Status: school trial.** The app is installed on a class set of Fire HD 10
> (13th Gen) tablets and is being used in lessons. Wider use depends on the
> Data Protection Officer's approval (see [docs/decision-log.md](docs/decision-log.md)).

```
 Teacher laptop (web browser)            Hub server (internet, HTTPS)          Pupil Fire tablets
 ┌──────────────────────────┐   wss    ┌─────────────────────────────┐  wss   ┌──────────────────────┐
 │ Dashboard: pupil cards,  │◄────────►│ Node.js                     │◄──────►│ Classroom Hub app     │
 │ start lesson, send link  │          │ tablets, setups: JSON file  │        │ works out on/off task │
 └──────────────────────────┘          │ live activity: memory only  │        │ on the tablet itself  │
                                       └─────────────────────────────┘        └──────────────────────┘
```

Tablets on public Wi-Fi usually can't talk directly to a laptop in the same
room, so everything goes through a server on the internet. All three parts only
make outgoing connections over the normal secure web port (443).

## What it does

| Feature | How |
|---|---|
| Pupil grid (name + tablet number) | Pupils join with the lesson's 4-character code and their name |
| Wrong or silly names | Duplicate names are flagged; the teacher can **ask a pupil to retype** their name or **remove** them |
| Pupils who didn't join | Connected tablets that aren't in any lesson are listed by number |
| Connection status | Each tablet keeps a live connection; no message for 45 s means "Not connected" |
| On task / off task | The teacher picks the allowed sites when starting a lesson; links they send are added automatically |
| Which app is in use | Android's *Usage access* permission (`UsageStatsManager`) |
| Which website (Silk) | An accessibility service reads Silk's address bar (proven on the Fire HD 10, 13th Gen). Only the domain is kept (e.g. `bbc.co.uk`) |
| Send a link to everyone or to selected pupils | Tap pupil cards to select them. The tablet shows a notification; tapping it opens Silk |
| Message pupils | One-tap or typed messages pop up over any app until the pupil presses OK (✓ received, ✓✓ seen) |
| Freeze screens | Covers tablets with "Eyes on your teacher" for up to 5 minutes; unfreeze any time |
| App updates | The app offers "Install update" outside lessons; one confirm tap per tablet |
| "I need help" | Pupils tap a button in the app or its notification; the card shows ✋ until the teacher presses Done |
| Needs attention | Cards are highlighted for help requests and pupils off task for 2+ minutes, and can be sorted to the top |
| Join code on the board | "Show on the board" opens a full-screen code page for the projector |
| Tablet health | The Tablets page shows app version, battery and permissions, and flags problems |
| Audit log | Teacher actions, viewable in the dashboard and deleted after 120 days |
| Received / opened ticks | The tablet confirms when the notification arrives and when it's tapped |
| Saved lesson setups | Save a lesson name and its on-task sites (e.g. "S3 Science": Teams + Achieve) and start it again in one tap. Shared by all staff |
| Tablet notes | A short note on the Tablets page, e.g. "Away for repair". A tablet with a note isn't flagged for not being seen |

### Privacy by design
- Nothing is monitored until a pupil joins a lesson, and monitoring stops when it ends (automatically after 2 hours at most).
- **No pupil names are stored.** Names exist in memory for the lesson only.
- What the server stores on disk: each school's name, council, town, school code, a hash of its teacher password and when a teacher last signed in; each tablet's number, a hash of its key, when it last connected (not who was using it) and any staff note; saved lesson setups (a lesson name and its sites); and the audit log. Staff are asked not to write pupils' names in tablet notes.
- The tablet decides on-task/off-task itself. A site is named to the server only when it is **off** the lesson list.
- Pupil activity is held in server memory only and cleared when the lesson ends. Nothing about what pupils did is written to disk.
- The audit log (`data/audit.log`) records teacher actions: signing in, starting and ending lessons, links and messages sent (including the message text), freezing, removing a pupil from a lesson, setting up tablets, notes and saved setups. It is encrypted on disk and entries are deleted after 120 days.
- The tablet shows a permanent notification saying when activity is being shared.

## Several schools and the admin page

- Every school has a permanent **school code** (e.g. `W7AVUP`) and its own
  shared teacher password. Teachers only see their own school.
- While the hub has **one school**, teachers sign in with just the password,
  as before. With two or more, the sign-in page also asks for the school
  code. The browser remembers it, and a school link (`/s/W7AVUP`) fills it in.
- The first school is created automatically from `TEACHER_PASSWORD` and
  `FIRST_SCHOOL_NAME` the first time the hub starts (including the first start
  after updating an older hub: its tablets, setups and audit log become that
  school's, and tablets carry on with nothing to redo). A copy of the old data
  file is kept as `store.json.before-schools`. After that, `TEACHER_PASSWORD`
  is no longer read: change passwords on the admin page.
- The **admin page** (`/admin`) lists every school with numbers only (tablets,
  app versions, lessons running, last teacher sign-in), and lets you add, edit,
  pause or delete a school and make a new teacher password. It never shows
  pupils' names or what tablets are doing.

**Turning on the admin page:** run `npm run admin-setup` in `server/`. It prints
a setup key: add it to an authenticator app (Microsoft or Google Authenticator,
"enter a setup key", time-based). On Render, add `ADMIN_TOTP_SECRET` (the key)
and `ADMIN_PASSWORD` (a long password of your own), then deploy. Signing in
needs both the password and the 6-digit code. Without both settings the admin
page stays off.

## Folders

```
server/    Hub server + teacher dashboard (Node.js, plain HTML/JS)
android/   Pupil app for Fire tablets (Kotlin)
docs/      Decision log and the tablet test plan
.github/   Automatic build: runs tests and produces the APK
```

## Try the dashboard on your computer (no tablets needed)

You need [Node.js](https://nodejs.org) 20 or newer.

```bash
cd server
npm install
TEACHER_PASSWORD=demo npm start               # dashboard at http://localhost:3000
# in a second terminal: 22 pretend tablets
TEACHER_PASSWORD=demo npm run simulate
```

Log in with `demo`, give the lesson a name, tick some sites and press
**Start lesson**. Within a few seconds, 22 pretend pupils join; two tablets
never join, and two pupils pick the same name.
On Windows PowerShell, set the password first with `$env:TEACHER_PASSWORD="demo"`.

Run the automated tests with `npm test`.

## Get the pupil app (APK)

GitHub builds it automatically on every push.

**On a tablet (no GitHub account needed):** open this link in Silk, then tap **Install**:
https://github.com/Mr-Hampson/Football-Dice-/releases/latest/download/classroom-hub.apk

Every build is also listed on the repository's **Releases** page. Releases
are public; this is for the school trial only. Make the repository private,
or remove the `release` job in `.github/workflows/build.yml`, before any
wider or commercial use.

To build it yourself, install Android Studio, open the `android` folder, then
choose **Build → Build APK(s)**.

**Use the same signing key for every build.** Otherwise each new version has
to be uninstalled first, and the permissions set up again. Create a key once
and add it as repository secrets: `HUB_KEYSTORE_BASE64`, `HUB_KEYSTORE_PASSWORD`,
`HUB_KEY_ALIAS` and `HUB_KEY_PASSWORD`. The build log step *Show signing
certificate* prints the key's SHA-256 fingerprint, so you can check every
build used it. **Back up the key.** If it's lost, every tablet needs the app
uninstalled and set up again.

## Set up a Fire tablet

The full checklist is in [docs/tablet-test-plan.md](docs/tablet-test-plan.md). In short:

1. **Settings → Security & Privacy → Apps from Unknown Sources**: allow Silk (or Files) to install apps.
2. Copy the APK to the tablet, or download it in Silk, then install it.
3. On the dashboard, open **Tablets** and press **Get setup code**. One code sets up any number of tablets for 24 hours. On the tablet, enter the hub address, the code and the **number on the tablet's sticker**.
4. In the app, press **Open settings** for each checklist item:
   - **Usage access**: if Fire OS hides this screen, connect the tablet to a laptop by USB (needs *Developer options → USB debugging*) and run:
     `adb shell appops set uk.school.classroomhub GET_USAGE_STATS allow`
   - **Website check**: Settings → Accessibility → *Classroom Hub website check* → On.

## Host the hub (Render)

The tablets are on public Wi-Fi, so the hub must be on the internet over
HTTPS. Teachers then just open its web address; nobody installs anything.
The repository includes `render.yaml`, which sets everything up on
[Render](https://render.com):

1. Sign up at render.com using **Sign in with GitHub**.
2. Choose **New → Blueprint**, pick this repository and the branch
   `claude/fire-tablets-classroom-system-trytro`, then **Apply**.
3. Wait for the first deploy (a few minutes). The hub's address is shown at
   the top of the service page, e.g. `https://classroom-hub-xxxx.onrender.com`.
4. The first school's teacher password is in the service's **Environment**
   tab (`TEACHER_PASSWORD`). It's only read when the first school is created;
   after that, change passwords on the admin page.
5. Schools and admin, also in the **Environment** tab (see *Several schools*):
   - `FIRST_SCHOOL_NAME`: the first school's name. Optional: it can be
     renamed on the admin page.
   - `ADMIN_PASSWORD` and `ADMIN_TOTP_SECRET`: turn on the admin page.
6. Security settings, also in the **Environment** tab:
   - `AUDIT_KEY`: encrypts the audit log on disk. Created for new setups; for an
     existing service, add it with a long random value and never change it.
   - `TEACHER_ALLOWED_IPS` (optional, **not used at present**): the school's
     public IP address(es), so the dashboard only works in school. Tablets are
     not affected. It's off because staff need access from home.

What it sets up: the Starter plan plus a 1 GB disk, in Frankfurt (EU). Render
has no UK region; confirm the location with the DPO. The disk holds the
schools, the tablet list, saved lesson setups and the encrypted audit log,
never anything about pupils.

**Updating the hub:** automatic deploys are off, because an update restarts the
hub and ends any running lessons. After changes are pushed, press
**Manual Deploy → Deploy latest commit** on Render, outside lesson times.

The `server/Dockerfile` is there for any other host that runs containers.
`http://` is only for testing on a home network. Never use it with real pupils.

### If Silk changes

If a Silk update stops website detection, open **Technical details** on a tablet,
note the new ID under *address-bar candidates*, add it to `urlBarIds` in
`server/config/device-config.json`, then deploy the hub. Every tablet picks it up
when it next connects, with no app update needed.

## Known limitations (prototype)

- **Silk website detection depends on Silk's layout.** It works on the school's tablets, but Amazon doesn't document Silk's screen layout, so a Silk update could break it (see *If Silk changes*).
- **Pupils can switch monitoring off** (force-stop, remove permissions, airplane mode). Without device-management control, this can't be prevented. The dashboard shows it as *Not connected* or *Can't tell*.
- **One shared teacher password per school**, no individual staff accounts yet. Glow/Microsoft sign-in is a later step.
- **Pupils can type someone else's name.** The tablet number on each card and the "retype name" request are the safeguards.
- **Shared Amazon account**: logins and history in Silk carry over to the next pupil. This needs a school "sign out at the end of the lesson" rule.
- **Domain-level only**: allowing `bbc.co.uk` allows all of the BBC site.
- Opening a link needs a tap from the pupil. Android doesn't let apps push pages onto the screen.
- No screen view or app blocking. **Freeze** covers the screen for up to 5 minutes but isn't a true device lock: a forced restart still works.
