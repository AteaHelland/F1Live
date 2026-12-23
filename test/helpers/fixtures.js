// TEST DATA, written by hand. Nothing here happened: the drivers, teams, circuit and times are made
// up. The shapes are F1's own: numbers as strings, lists that later updates patch with objects keyed
// by index, "_deleted" to take keys away, times in race control messages in UTC without a "Z".
export const DRIVERS = [
  // number, three letters, name, team, colour
  ['1', 'ALF', 'Test ALFA', 'Test Team Red', 'E8002D'],
  ['4', 'BRA', 'Test BRAVO', 'Test Team Red', 'E8002D'],
  ['16', 'CHA', 'Test CHARLIE', 'Test Team Blue', '3671C6'],
  ['44', 'DEL', 'Test DELTA', 'Test Team Blue', '3671C6'],
  ['63', 'ECH', 'Test ECHO', 'Test Team Green', '229971'],
  ['81', 'FOX', 'Test FOXTROT', 'Test Team Green', '229971'],
];

export const iso = (ms) => new Date(ms).toISOString();
export const f1Utc = (ms) => iso(ms).slice(0, 19);
export const lapTime = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(3).padStart(6, '0')}`;
export const byNumber = (fn) => Object.fromEntries(DRIVERS.map((d, i) => [d[0], fn(d, i)]));

// `start` is the scheduled start in ms; the circuit is two hours ahead of UTC.
export function sessionInfo({ name = 'Race', type, start, number = 5, circuit = 'Testville', key = 9001 } = {}) {
  const local = iso(start + 2 * 3600000).slice(0, 19), day = local.slice(0, 10);
  return {
    Meeting: { Key: 1200 + number, Name: `${circuit} Grand Prix`, OfficialName: `TEST DATA ${circuit.toUpperCase()} GRAND PRIX`, Location: circuit, Number: number,
      Country: { Key: 1, Code: 'TST', Name: 'Testland' }, Circuit: { Key: 63 + (circuit === 'Testville' ? 0 : circuit.length), ShortName: circuit } },
    ArchiveStatus: { Status: 'Generating' },
    Key: key, Type: type || (/Practice/.test(name) ? 'Practice' : /Qualifying/.test(name) ? 'Qualifying' : 'Race'), Name: name,
    StartDate: local, EndDate: iso(start + 4 * 3600000).slice(0, 19), GmtOffset: '02:00:00',
    Path: `${day.slice(0, 4)}/${day}_${circuit}_Grand_Prix/${day}_${name.replaceAll(' ', '_')}/`,
  };
}

const sector = (v = '') => ({ Stopped: false, Value: v, Status: 0, OverallFastest: false, PersonalFastest: false, Segments: [{ Status: 0 }, { Status: 0 }] });
export const timingLine = (num, pos, extra = {}) => ({
  GapToLeader: pos === 1 ? 'LAP 1' : `+${pos - 1}.500`, IntervalToPositionAhead: { Value: pos === 1 ? 'LAP 1' : '+1.500', Catching: false },
  Line: pos, Position: String(pos), ShowPosition: true, RacingNumber: num, Retired: false, InPit: false, PitOut: false, Stopped: false, Status: 64,
  Sectors: [sector(), sector(), sector()], Speeds: { I1: { Value: '', Status: 0 }, I2: { Value: '', Status: 0 }, FL: { Value: '', Status: 0 }, ST: { Value: '', Status: 0 } },
  BestLapTime: { Value: '' }, LastLapTime: { Value: '', Status: 0, OverallFastest: false, PersonalFastest: false }, NumberOfLaps: 0, NumberOfPitStops: 0, ...extra,
});

// The whole state of a session about to start (or, with `status`, further along).
export function sessionState({ status = 'Inactive', totalLaps = 50, ...info }) {
  const si = sessionInfo(info);
  return {
    SessionInfo: si,
    SessionStatus: { Status: status },
    TrackStatus: { Status: '1', Message: 'AllClear' },
    ...(si.Type === 'Race' ? { LapCount: { CurrentLap: 1, TotalLaps: totalLaps } } : {}),
    DriverList: byNumber(([n, tla, name, team, colour], i) => ({ RacingNumber: n, Tla: tla, FullName: name, BroadcastName: name.toUpperCase(), TeamName: team, TeamColour: colour, Line: i + 1 })),
    TimingData: { Lines: byNumber(([n], i) => timingLine(n, i + 1)), Withheld: false },
    TimingAppData: { Lines: byNumber(([n], i) => ({ RacingNumber: n, Line: i + 1, GridPos: String(i + 1), Stints: [{ LapFlags: 0, Compound: 'MEDIUM', New: 'true', TyresNotChanged: '0', TotalLaps: 0, StartLaps: 0 }] })) },
    RaceControlMessages: { Messages: [{ Utc: f1Utc(info.start - 1200000), Lap: 1, Category: 'Flag', Flag: 'GREEN', Scope: 'Track', Message: 'GREEN LIGHT - PIT EXIT OPEN' }] },
    WeatherData: { AirTemp: '21.4', Humidity: '48.0', Pressure: '1012.4', Rainfall: '0', TrackTemp: '34.8', WindDirection: '210', WindSpeed: '1.9' },
  };
}

// What F1 sends when a car completes a lap: the last sector and the lap in one update.
export const lapDone = (num, lap, secs, { s3 = '27.000', pos, gap } = {}) => ({ Lines: { [num]: {
  NumberOfLaps: lap, Sectors: { 2: { Value: s3 } }, LastLapTime: { Value: lapTime(secs) },
  ...(pos ? { Position: String(pos) } : {}), ...(gap != null ? { GapToLeader: gap } : {}),
} } });
