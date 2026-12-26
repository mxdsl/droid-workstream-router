import assert from 'node:assert/strict';
import * as fsp from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const GERMAN_CHAR_RE = /[äöüÄÖÜß„“]/;

const BANNED_CLI_AND_WIRE_RE = new RegExp(
  [
    '--sofort\\b',
    '--kennwort\\b',
    '--ersetzen\\b',
    '--kopien-verwerfen\\b',
    '\\bmainwechsel\\b',
    '\\bMAINWECHSEL(?:_OFFEN)?\\b',
    '\\bHANDOFF_DATEN\\b',
    '\\bENTLASSEN\\b',
    '\\b(?:regel|auftrag):',
    '\\bnutzer\\b',
    '\\b(?:projekt|uebergabe|uebernahme|nachfolger|kennwort|grund|quelle|kopie_von|frage|platz)=',
    '\\b(?:bis|neu)=',
    '\\bVon\\s+"',
  ].join('|'),
);

const BANNED_RECORD_AND_STATE_RE = new RegExp(
  '\\b(?:' + [
    'auftrag',
    'arbeitsstand_ref',
    'nachweis_ref',
    'naechster_schritt',
    'projektregeln',
    'nutzerfragen',
    'freigaben',
    'vorgaenger',
    'mainVorgaenger',
    'nachfolger',
    'offene_fragen',
    'offene_frage',
    'weitere_fragen',
    'plaetze',
    'uebergabe',
    'uebergabeNr',
    'uebernahme',
    'kopie_von',
    'anfrage',
    'vorStart',
    'offenBeiStart',
    'angenommen',
    'nicht_gesendet',
    'abgelehnt',
    'unbekannt',
    'nachholen',
    'umleitungen',
    'antwort',
    'antwortAn',
    'verbraucht',
    'kennwort',
    'grund',
    'projekt',
    'entlassung',
    'abschlussAt',
    'startOffen',
    'gestartet',
    'versuch',
    'versuche',
    'gemeldet',
    'handoffNr',
    'mainwechselId',
    'keine',
  ].join('|') + ')\\b',
);

const BANNED_UPPER_CODES_RE = new RegExp(
  '\\b(?:' + [
    'ABGEBROCHEN', 'ABGELEHNT', 'ABWEICHEND', 'AKTIV', 'AKTIVE_ROLLE', 'ALTEINTRAG',
    'ANFRAGE_FEHLT', 'ANGEBOT', 'ARCHIVIERT', 'BEANTWORTET', 'BELEGT', 'BEREITS_KIND',
    'BESTAETIGT', 'DATEI_FEHLT', 'DATENSATZ', 'DATENSATZ_ZU_GROSS', 'DEINSTALLIERT',
    'EINSTELLUNGEN_NICHT_LESBAR', 'ENDE', 'ENTLASSEN', 'ENTWURF', 'ERSETZT',
    'FALSCHER_HOST', 'FALSCHER_MARKER', 'FALSCHER_ZUSTAND', 'FALSCHES_VERZEICHNIS',
    'FALSCHES_ZIEL', 'FEHLGESCHLAGEN', 'FORMAT_VERALTET', 'FREIGEGEBEN', 'FRIST',
    'GEPATCHT', 'GEPLANT', 'GESCHLOSSEN', 'GESTARTETER_NACHFOLGER', 'GESTOPPT',
    'HANDOFF_DATEN', 'HOST_UNBEKANNT', 'IM_VERLAUF_NACHGEWIESEN', 'KATALOG',
    'KEINE_ANTWORT', 'KEINE_SESSION', 'KEINE_UEBERGABE', 'KEIN_MAIN',
    'KEIN_MAINWECHSEL', 'KEIN_PROJEKT', 'KEIN_ZUGRIFF', 'KENNWORT_FALSCH',
    'KOPIEN_OFFEN', 'LOCK_BELEGT', 'MAINWECHSEL', 'MAINWECHSEL_OFFEN',
    'MAIN_ARCHIVIERT', 'MAIN_GEAENDERT', 'MAIN_UEBERGABE_OFFEN', 'MODELL',
    'MODELLE_NICHT_LESBAR', 'MODELL_FEHLGESCHLAGEN', 'MODELL_FEHLT',
    'MODELL_UNBEKANNT', 'NACHRICHTENORDNER_UNSICHER', 'NICHT_ARCHIVIERT',
    'NICHT_EIGEN', 'NICHT_ENTLASSEN', 'NICHT_GEEIGNET', 'NICHT_GESENDET',
    'NICHT_NACHWEISBAR', 'NICHT_PRUEFBAR', 'NICHT_SCHREIBBAR', 'NICHT_UTF8',
    'NICHT_ZUGEORDNET', 'NUR_MIT_SOFORT', 'OFFEN', 'OFFENE_ENTLASSUNG',
    'OFFENE_PLAETZE', 'PATCH_UNKLAR', 'PLATZ_GEAENDERT', 'PROTOKOLLVERSION',
    'SCHLIESST', 'SPERRE_UNSICHER', 'STARTET', 'START_ABGELEHNT',
    'START_MEHRDEUTIG', 'SUCHE_ZU_FRUEH', 'TEAM_IM_UMBAU', 'TITEL_UNBEKANNT',
    'UEBERGABE_LAEUFT', 'UEBERGABE_OFFEN', 'UEBERGABE_VERWORFEN',
    'UEBERGABE_WEITERGEFUEHRT', 'UMGELEITET', 'UMGESCHALTET', 'UNBEKANNT_TYP',
    'UNKLAR', 'UNLESBAR', 'VERALTET', 'VERLAUF', 'VERSUCH', 'VERWORFEN',
    'ZIEL_WEG', 'ZUORDNEN', 'ZUSTELLUNG', 'ZU_VIELE_PLAETZE',
  ].join('|') + ')\\b',
);

const BANNED_PROSE_RE = /\b(?:Ansehen|Fortsetzen|Verwerfen|Platz|Entscheidung|Bedarf|Risiko|bereits|steht|braucht|setzt|archivieren|unklar)\b/i;

async function listFiles(rel) {
  const entries = await fsp.readdir(path.join(REPO_ROOT, rel), { withFileTypes: true });
  const nested = await Promise.all(entries.map((e) => (e.isDirectory()
    ? listFiles(`${rel}/${e.name}`) : [`${rel}/${e.name}`])));
  return nested.flat();
}

async function collectPublicFiles() {
  const relPaths = ['.factory-plugin/marketplace.json', 'LICENSE', 'README.md', ...await listFiles('workstream-router')].sort();
  return Promise.all(relPaths.map(async (rel) => ({ rel, text: await fsp.readFile(path.join(REPO_ROOT, rel), 'utf8') })));
}

test('english-only: README, LICENSE, and the plugin files contain zero German characters or retired German tokens', async () => {
  const files = await collectPublicFiles();
  assert.ok(files.length >= 20, `expected at least 20 public files, got ${files.length}`);

  const violations = [];
  const checks = [
    ['german-char', GERMAN_CHAR_RE],
    ['cli-or-wire', BANNED_CLI_AND_WIRE_RE],
    ['record-or-state', BANNED_RECORD_AND_STATE_RE],
    ['upper-code', BANNED_UPPER_CODES_RE],
    ['german-prose', BANNED_PROSE_RE],
  ];

  for (const { rel, text } of files) {
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      for (const [kind, re] of checks) {
        const m = re.exec(line);
        if (m) {
          violations.push(`${rel}:${i + 1} [${kind}] matched "${m[0]}"`);
        }
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found ${violations.length} German token(s) in public files:\n${violations.slice(0, 60).join('\n')}`,
  );
});
