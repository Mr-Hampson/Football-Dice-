# Plan: several schools on one hub

Status: **steps 1 and 2 are built** (Dec 2026); steps 3 and 4 are planned.
The school's name, the hub address and contact details stay out of this
public repository.

## Order of work

| Step | What | Needs an app update? |
|---|---|---|
| 1 | Separate logins per school; the current login becomes the first school (**built**) | No |
| 2 | Admin page: all schools at a glance (**built**) | No |
| 3 | Amazon Appstore listing | **Yes** (separate Appstore build) |
| 4 | Sign-up page for new schools | No (but most useful after step 3) |

Steps 1 and 2 can be deployed without touching the tablets.

## 1. Logins per school

**Schools.** Each school gets a record: a random, permanent **school code**
(e.g. `W7AVUP`, six characters from the same no-lookalike alphabet as join codes), its name,
local authority and town (two schools with the same name are told apart by
code, council and town), a hashed password (scrypt, never stored as text), when
it was created, and whether it's active or suspended.

**Everything gets a school.** Tablets, setup codes, saved lesson setups,
lessons (in memory) and audit entries each carry the school ID. Every teacher
request is limited to the signed-in school:
- the Lesson, Tablets and Audit pages only show that school's data;
- a tablet can only join a lesson of its own school, even with a valid code
  from another school;
- live updates go only to dashboards of the same school;
- join codes stay unique across the whole hub.

**Signing in.** Teachers enter a **school code** and the school's password.
The browser remembers the school code, so in practice teachers type only the
password, as now. A school-specific link (`/s/W7AVUP`) fills in the code for
bookmarks. While the hub has only one school, the code isn't asked for.

**Moving the current school over (no tablet changes).** On the first start
after the update, if there are no schools yet, the hub creates one from two
Render settings: `FIRST_SCHOOL_NAME` (set on Render, not in the repository)
and the existing `TEACHER_PASSWORD`. Every existing tablet, setup and audit
entry is assigned to it. Tablets keep their keys, so nothing needs to be
redone on the trolley. The school's name is shown in the dashboard's top bar,
and its code on the admin page.

**Later:** individual teacher logins (each teacher with their own email and
password, or Glow / Microsoft sign-in) fit on top of this: a teacher belongs
to a school. That's still an open question for the council.

**Tests that must pass before deploying:** school A can never see, change or
join anything of school B (lessons, tablets, setups, audit, live updates,
setup codes, join codes).

## 2. Admin page

A separate page (`/admin`) with its own sign-in: an `ADMIN_PASSWORD` set on
Render, plus a one-time code from an authenticator app (TOTP), because this
login can reach every school.

It shows, for each school:
- name, school ID, council and town, date created, active or suspended;
- tablets set up, tablets seen in the last 7 days, and app versions in use;
- lessons running now (**a count only**), and the date of the last teacher sign-in;
- problems, e.g. tablets on an old app version.

Actions: create a school, reset its password, suspend or reactivate it,
delete it (with its tablets and setups), and approve sign-up requests (step 4).
Admin actions go in an admin audit log.

**Privacy: the admin page shows counts, never pupils' names, lesson contents
or what tablets are doing.** Each school (or its council) is the data
controller for its lessons; the hub's operator only needs to see that the
service is working.

## 3. Amazon Appstore

Publishing on the Appstore makes installing simpler (no "unknown sources" or
download link), but it needs a separate **Appstore build** of the app:

- **Built-in hub address.** Schools no longer type it. Setup becomes: school
  setup code + the number on the tablet's sticker. The setup code identifies
  the school (step 1).
- **No self-updating.** Appstore apps must update through the Appstore, so the
  Appstore build leaves out the in-app updater and the install permission.
  The current sideloaded build keeps both.
- **Signing:** check whether the Appstore version can be installed over the
  sideloaded one. If Amazon signs it with a different key, moving the existing
  tablets to it means uninstalling and setting each one up again (about a
  minute each). They can also stay on the sideloaded build.
- **Review risks:** the app uses an accessibility service and Usage access to
  see which app and site is in use. Amazon's policies require a clear
  explanation, an in-app disclosure before permissions are requested, and a
  privacy policy link. Monitoring apps get extra scrutiny, so expect questions.
  The app is used by children, which needs answering honestly in the listing.
- **Account:** an Amazon Developer account (free), in the name of whoever will
  publish the app. Check with the school or council first: who publishes it,
  and who owns the app if it's offered to other schools.

## 4. Sign-up page

A public page (`/signup`) where a school asks to join. It asks for the school
name, council, town, the contact's name, **work email** and role, and roughly
how many tablets, and asks them to accept the terms and the data processing
agreement.

- **Requests are approved by hand** on the admin page at first. That keeps out
  spam and anyone who isn't a school. On approval, the admin page gives a
  one-time link to send to the contact, where they set the school's password.
  This avoids needing an email-sending service at the start.
- Protection: failed-attempt limits, a hidden "honeypot" field for bots, and no
  outside captcha (the strict content security policy stays).
- **New personal data:** the contact's name and work email are stored. The
  privacy notice and the decision log need updating, and requests that aren't
  approved are deleted after 30 days.

## Before other schools use it

These aren't code, but they block step 4:
- **Data protection role.** Hosting the hub for other schools makes its
  operator a data processor for them. Each school or council needs a data
  processing agreement and its own DPIA (a template would help). Check whether
  ICO registration is needed.
- **Who runs the service:** personal, school or council. This affects the
  Appstore publisher name, hosting costs and support.
- **The repository is public**, and so are the sideloaded app releases. That's
  fine for the code, but decide before wider use (see the README).
- **Hosting:** one Render Starter service should cope with a handful of
  schools. Move from the JSON file to a database (e.g. SQLite) before about
  10 schools. The council's answer on EU or UK hosting applies to every school.
