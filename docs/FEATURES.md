# Features of the beta

Four views in the header (at the bottom on a phone): **Live**, **Compare**, **Strategy** and
**History**. Alerts are under the bell, profiles in a menu next to the layout button. Live is the
dashboard as before.

## What the numbers are

| Word | Meaning |
| --- | --- |
| measured | F1 sent it: lap and sector times, tyres, stops, speed, throttle, brake, gear, RPM |
| derived | Arithmetic on measurements: differences, medians, distance, trends |
| estimate | A model with assumptions: everything Strategy says about what comes next |

F1 never sends fuel load, tyre temperature or wear, steering angle or distance.

The views also say where data is from: **live** (the session that is on), **replay** (a recording,
up to the point being played), **recorded** (a session that is over, as saved here), **historical**
(earlier sessions: saved here, or results from Jolpica) or **demo** (made up).

Spoiler-free and the broadcast delay work in the new views as in Live: an unwatched session stays
covered, and the session on screen only shows what the page has reached. Notifications and Discord
messages are sent by the server, which knows nothing about spoiler-free.

## Compare

Put 2 to 6 laps side by side: several drivers, several laps of one driver ("+ Lap"), or two
sessions. One lap is the reference.

- Lap and sector times, tyre and tyre age (measured), differences to the reference (derived).
- Speed, throttle, brake, gear, RPM and the time difference around the lap. This needs car data:
  an F1 TV token while the session was recorded or imported, and a recording that is still kept.
  Without it the times are still shown.
- Lap times over the session, and stints.
- In a replay, "Up to the replay" or "Whole session".

Limits to keep in mind:

- **Distance is derived** (speed added up over the lap). The horizontal axis is progress through the
  lap, lined up at the sector lines.
- F1 sends car data about four times a second, so short events are rounded off. Gaps over 1.5
  seconds are left empty.
- Brake is on or off, not pressure.
- F1 stamps car data with its own clock. The offset to the lap times is found from the speeds at
  the finish line; when that isn't possible the page says so, and traces may sit a little off.
- Laps from different circuits can be compared by their times only.

## Strategy

Pick a driver in a race or sprint: tyres, the next stop, where they might finish, what a stop costs,
plans to the flag, when to stop, tyre wear, undercut and overcut against the cars around, and what a
safety car would change. It runs in your browser on what the page is showing, so it follows delay
and replay. It can also be a card in a profile.

**All of it is an estimate.** How it works, in plain words:

1. A lap time is taken to be the driver's pace, plus how much slower this tyre compound is, plus a
   fixed loss for every lap of the tyre's age, minus what the car gains as fuel burns off.
2. Those numbers are read from the clean laps of the whole field so far (no first lap, stops,
   safety cars or laps far off). They start from typical values and move as laps come in. Where
   there is too little to go on, the typical value is used and the page says "assumed".
3. Fuel is not measured: 0.03 s a lap per kilo, about 70 kg at the start from 2026 (110 before),
   a third of that in a sprint.
4. The time lost in a stop is what you set under ⚙, or measured in this race once there are three
   ordinary stops, or a typical value for the circuit. Under a safety car it is taken as 55 %, under
   a VSC 65 %.
5. Every plan with no, one or two more stops is tried (stints of at least 5 laps, two dry compounds
   in a dry race). The quickest is suggested, or one with fewer stops when the two are within 3
   seconds.

Not modelled: traffic and track position, tyres falling off a cliff, which tyre sets are left,
engine and battery modes, special rules at single events, and safety cars, rain, damage or
retirements still to come.

**Confidence** (low, medium, high) says how much there is to go on. It is not the chance of being
right. Early in a race it is low, and wrong by tens of seconds is normal there; see the numbers from
one real race in [BETA.md](../BETA.md).

It gives no answer, and says why, in practice and qualifying, when wet or intermediate tyres are on,
with fewer than 3 clean laps by the driver, without a lap count, near or after the finish, and for a
driver who is out.

While F1 hasn't yet said which tyres went on at a stop, the last answer stays (for up to three laps)
and says which lap it is from. The same happens at the flag while the driver is still on the way to
it.

### Race review

Once the race or sprint on screen is over, Strategy looks back instead. On a saved race in History,
**Race review** goes straight there. A race you haven't watched stays covered.

- **What is compared.** What the driver did, against other tyres and stop laps with one or two stops
  (or as many as were made). Both sides are the model's time for that race, so what the model gets
  wrong about the driver or the day is wrong in both. The real race time is shown beside it, never
  compared with a plan. "How well the model fits" says how far apart the two are.
- **Plus and minus.** Each plan has a ±. A difference inside it says nothing. It covers how well the
  tyres are known, how much stints differ by themselves, stops that are not shared, the luck of the
  quickest of many plans, and how far the model is off for this driver.
- **The verdict** is "There was a quicker one", "The best there was", "Too close to call" or "Can't
  be told". The last is for a real safety car, part of the field on wet tyres, a long repair or an
  unknown race time. Few races will give a clear answer.
- **Hindsight.** A stop is priced as on that lap, so cheaper under a safety car or VSC that really
  came. Nobody knew that during the race. The plan says so.
- **Tyres few cars drove that far.** A plan that runs a tyre to an age that fewer than three cars had
  clean laps at is listed with a warning, and is never called quicker. No plan runs a tyre longer
  than somebody did.
- Time in the pit lane without new tyres (a penalty, a repair) and unusually long stops are named and
  taken out of what the model is off by.

No review for practice or qualifying, a driver who did not finish or used wet or intermediate tyres,
a race with a red flag (tyres can be changed for free) or with too few clean laps. Traffic, track
position, which tyre sets were left and what others would have done in answer are not modelled.

## History

Built from the sessions saved on your server, plus Jolpica for season figures. Import past sessions
to fill it.

- **Sessions**: search by season, event, driver, team, session type, tyre or words. Open one for
  results, pace (derived), stints, stops, sectors and weather, or replay it. What is missing is said.
- **Trends** over a season, per driver or team (all derived): qualifying gap to the fastest lap,
  race pace against the field, time standing still, and tyre wear (how much more than the field a
  driver's laps slowed over long stints; a hint, F1 sends no wear). Rounds you don't have are
  listed and leave a hole. A trend line needs four rounds.
- **Season**: points, wins, podiums, poles, retirements and averages from Jolpica.
- **Circuits**: best lap per driver and year at one circuit (measured). Years differ in cars, tyres
  and weather.
- **Tyre strategies**, under Circuits: what the first ten did in each saved race (or sprint) there,
  stint by stint, with safety cars, and the most used strategy, number of stops and stint lengths.
  A stop here is a change of tyres. With one or two years saved it says that this shows what was
  done, not what usually is.
- **Tyre filter**: in Sessions, Trends and Circuits. It keeps sessions, laps or stints on that tyre.
  Pit stop times have none.

## Alerts

Safety car, VSC, red flag, yellow and green, session start and end, pit stops, position changes,
penalties, investigations and race control messages. By default only safety car, VSC, red flag and
session are on. Choose categories and drivers per device.

- **In the page**: a bell with an unread count and short pop-ups. They wait for your broadcast
  delay, and ones from a session hidden by spoiler-free stay hidden until "Show anyway".
- **Notifications** on a phone or computer, also with the page closed, after a delay you set (it
  starts at the page's). Needs https, see [CONFIGURATION.md](CONFIGURATION.md#alerts-on-phones-and-computers).
- **Discord**, for a whole channel.

Pit stops and position changes are worked out from the timing and can be late or wrong where the
timing is. Positions only in races, not on the first lap, around stops or under safety cars. Flags
for single sectors raise nothing.

## Keeping your place

Compare, Strategy and History redraw when data arrives without moving what you are reading, and
wait while you are scrolling.

## Profiles

A profile is a way the dashboard looks: which cards, where, how wide and tall, text size (normal,
tight, large), a full or slim header, and insights as separate cards or one. Built in: **TV**,
**Race Engineer**, **Qualifying**, **Mobile** and **Custom**. Change, rename, duplicate, reset,
export to a file and import. Profiles are shared by all devices; which one is in use is chosen per
device. With none chosen, Standard and Beta view work as before. Full screen is in the same menu; on
iPhone it only hides the page's own bars.
