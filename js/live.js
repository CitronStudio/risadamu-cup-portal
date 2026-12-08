// 開催中の大会の途中経過を、運営が当日入力している大会用スプレッドシートから読み込むレイヤー。
//
// 履歴スプレッドシートと違い、ここはgviz APIではなくCSVエクスポートをfetchで取得している。
// gvizは列ごとに型を1つに決めて型の合わない値を捨てるため、見出し行（「持ち点」等の文字列）と
// 入力値（数値）が同じ列に交互に並ぶ「結果入力」シートでは、入力が少ない序盤に数値側が消えてしまう。
// CSVエクスポートは型推論が無く、CORSも許可されている（Access-Control-Allow-Origin: *）。
// ただし値はセルの表示形式どおりの文字列で来る（マイナスが「▲19.2」など）ので parseSheetNumber で戻す。

const LIVE_TOURNAMENT_NO = 'live';

// 1卓4人の持ち点（3桁表記、25,000点持ち＝250）の合計。これに一致した卓だけを「確定」として集計する
// （運営シート側の「OK / Check」判定と同じ基準）。
const LIVE_TABLE_TOTAL = 1000;

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += c;
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function parseSheetNumber(s) {
  const t = String(s ?? '').trim().replace(/,/g, '').replace(/^[▲△]/, '-');
  if (t === '') return null;
  const n = Number(t);
  return Number.isNaN(n) ? null : n;
}

async function fetchSheetCsv(sheetId, gid) {
  // ブラウザやGoogle側のキャッシュで古い結果が返らないよう、毎回URLを変える。
  const url = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv&gid=${gid}&_=${Date.now()}`;
  let res;
  try {
    res = await fetch(url, { cache: 'no-store' });
  } catch (e) {
    throw new Error('大会スプレッドシートの読み込みに失敗しました（ネットワークエラー、または共有設定が「リンクを知っている全員」になっていない）');
  }
  if (!res.ok) throw new Error(`大会スプレッドシートの取得に失敗しました（HTTP ${res.status}）`);
  const text = await res.text();
  if (/^\s*</.test(text)) {
    throw new Error('大会スプレッドシートが公開されていません（共有設定を「リンクを知っている全員が閲覧可」にしてください）');
  }
  return parseCsv(text);
}

// 「参加者」シート: B1に開催日、2行目以降に No. / 名前 / チーム名 / チームNo. / チームコード。
function parseLiveParticipants(rows) {
  const dateText = String((rows[0] && rows[0][1]) || '').trim();
  const teamNames = new Map();
  for (const r of rows.slice(1)) {
    const name = String(r[2] || '').trim();
    const teamName = String(r[3] || '').trim();
    const code = String(r[5] || '').trim();
    if (name && code && teamName) teamNames.set(code, teamName);
  }
  return { dateText, teamNames };
}

// 「結果入力」シート: 「Match #N」の行のあとに見出し行、続く4行が各選手
// （B:No. / C:名前 / E:チームコード / F:持ち点 / G:順位 / I:得点）。
function parseLiveMatches(rows) {
  const matches = [];
  for (let i = 0; i < rows.length; i++) {
    const m = String((rows[i] && rows[i][1]) || '').match(/^Match\s*#(\d+)/);
    if (!m) continue;
    const players = [];
    for (let k = 0; k < 4; k++) {
      const r = rows[i + 2 + k] || [];
      const name = String(r[2] || '').trim();
      if (!name) continue;
      players.push({
        name,
        teamCode: String(r[4] || '').trim(),
        soten: parseSheetNumber(r[5]),
        rank: parseSheetNumber(r[6]),
        point: parseSheetNumber(r[8]),
      });
    }
    if (players.length === 0) continue; // 組み合わせが割り当てられていない予備の枠

    const confirmed =
      players.length === 4 &&
      players.every((p) => p.soten != null && p.rank != null && p.point != null) &&
      players.reduce((sum, p) => sum + p.soten, 0) === LIVE_TABLE_TOTAL;

    matches.push({
      matchNo: Number(m[1]),
      confirmed,
      // 確定卓は既存の大会詳細と同じく着順で並べ、未確定卓は座順（シートの並び）のまま
      players: confirmed ? players.slice().sort((a, b) => a.rank - b.rank) : players,
    });
  }
  return matches.sort((a, b) => a.matchNo - b.matchNo);
}

// 「減点」シート: No. / Name / Team / TNo. / (チームコード) / チョンボ / 減点。
function parseLiveDeductions(rows, teamNames) {
  const header = rows[0] || [];
  const chomboIdx = header.findIndex((h) => String(h).trim() === 'チョンボ');
  const teamNameIdx = header.findIndex((h) => String(h).trim() === 'Team');
  const nameToCode = new Map();
  for (const [code, name] of teamNames) nameToCode.set(name, code);

  const map = new Map();
  if (chomboIdx < 0) return map;
  for (const r of rows.slice(1)) {
    const chombo = parseSheetNumber(r[chomboIdx]) || 0;
    if (!chombo) continue;
    let code = String(r[4] || '').trim();
    if (!code && teamNameIdx >= 0) code = nameToCode.get(String(r[teamNameIdx] || '').trim()) || '';
    if (!code) continue;
    const k = deductionKey(LIVE_TOURNAMENT_NO, code);
    map.set(k, (map.get(k) || 0) + chombo);
  }
  return map;
}

async function loadLiveData() {
  const cfg = CONFIG.LIVE;
  const [participantRows, resultRows, deductionRows] = await Promise.all([
    fetchSheetCsv(cfg.SHEET_ID, cfg.GID.participants),
    fetchSheetCsv(cfg.SHEET_ID, cfg.GID.results),
    // 減点シートが無くても途中経過は出す
    fetchSheetCsv(cfg.SHEET_ID, cfg.GID.deduction).catch(() => []),
  ]);

  const { dateText, teamNames } = parseLiveParticipants(participantRows);
  const matches = parseLiveMatches(resultRows);
  const deductions = parseLiveDeductions(deductionRows, teamNames);

  // 各選手の対局予定（試合番号順）。未確定の選手・チームも順位表に0点で並べるのに使う。
  const schedule = new Map();
  for (const m of matches) {
    for (const p of m.players) {
      if (!schedule.has(p.name)) schedule.set(p.name, { teamCode: p.teamCode, matchNos: [] });
      schedule.get(p.name).matchNos.push(m.matchNo);
    }
  }

  // 確定卓だけを、履歴シートのResultと同じ形の行にして既存の集計関数に渡す。
  const results = [];
  for (const m of matches) {
    if (!m.confirmed) continue;
    for (const p of m.players) {
      results.push({
        matchNo: m.matchNo,
        name: p.name,
        soten: p.soten,
        rank: p.rank,
        point: p.point,
        teamCode: p.teamCode,
        tournamentNo: LIVE_TOURNAMENT_NO,
      });
    }
  }

  const standings = computeTournamentStandings(results, LIVE_TOURNAMENT_NO, deductions, schedule);

  return {
    name: cfg.NAME,
    dateText,
    teamNames,
    matches,
    participants: schedule.size,
    confirmedCount: matches.filter((m) => m.confirmed).length,
    ...standings,
  };
}
