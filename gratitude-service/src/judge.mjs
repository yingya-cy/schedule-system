// 评委端：按部门分片打分 + 排名/综测名单计算
// 通过 registerJudgeRoutes(app, ctx) 挂载到主服务
import crypto from 'crypto';

const DIMS = [
  ['real', 'score_real', 30],
  ['theme', 'score_theme', 25],
  ['quality', 'score_quality', 15],
  ['text', 'score_text', 15],
  ['creative', 'score_creative', 15],
];

export function registerJudgeRoutes(app, ctx) {
  const { q, q1, ok, fail, adminOnly, todayStr } = ctx;

  // ---------- 会话 ----------
  const judgeTokens = new Map(); // token -> {id,name,dept,slice_no}

  function judgeOf(req) {
    const t = req.headers['x-judge-token'] || req.query.judge_token;
    if (!t || !judgeTokens.has(t)) return null;
    return judgeTokens.get(t);
  }
  function judgeOnly(req, res, next) {
    const j = judgeOf(req);
    if (j) { req.judge = j; return next(); }
    return res.status(401).json({ success: false, error: '需要评委身份，请重新登录' });
  }

  const logJudgeLogin = (row, okFlag, req, name, sid) => {
    try {
      const ip = String((req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')).split(',')[0].trim();
      const ua = String(req.headers['user-agent'] || '').slice(0, 250);
      q('INSERT INTO gratitude_judge_logins (judge_id,name,student_id,ok,ip,ua) VALUES (?,?,?,?,?,?)',
        [row ? row.id : null, name, sid, okFlag ? 1 : 0, ip, ua]).catch(() => {});
    } catch (_) {}
  };

  // ---------- 1. 评委登录：姓名 + 学号 ----------
  app.post('/api/judge/login', async (req, res) => {
    try {
      const name = String((req.body || {}).name || '').trim();
      const sid = String((req.body || {}).student_id || '').trim();
      if (!name || !sid) return fail(res, '请填写姓名和学号');
      const rows = await q(
        'SELECT id, name, dept, student_id, role, slice_no FROM gratitude_judges WHERE student_id = ? AND slice_no IS NOT NULL',
        [sid]
      );
      if (!rows.length) { logJudgeLogin(null, 0, req, name, sid); return fail(res, '不在评委名单里（或不属于评分部门）', 403); }
      const j = rows.find(r => String(r.name).replace(/\s/g, '') === name.replace(/\s/g, ''));
      if (!j) { logJudgeLogin(null, 0, req, name, sid); return fail(res, '姓名与学号不匹配', 403); }
      logJudgeLogin(j, 1, req, name, sid);
      const token = crypto.randomBytes(24).toString('hex');
      judgeTokens.set(token, { id: j.id, name: j.name, dept: j.dept, slice_no: j.slice_no });
      return ok(res, { token, name: j.name, dept: j.dept, role: j.role, slice_no: j.slice_no });
    } catch (e) { fail(res, e.message, 500); }
  });

  app.post('/api/judge/logout', (req, res) => {
    const t = req.headers['x-judge-token'];
    if (t) judgeTokens.delete(t);
    ok(res, { logged_out: true });
  });

  // ---------- 2. 我的概览 ----------
  app.get('/api/judge/me', judgeOnly, async (req, res) => {
    try {
      const j = req.judge;
      const [{ total }] = await q('SELECT COUNT(*) AS total FROM gratitude_slices WHERE slice_no = ?', [j.slice_no]);
      const [{ scored }] = await q(
        'SELECT COUNT(*) AS scored FROM gratitude_scores s JOIN gratitude_slices sl ON sl.participant_id = s.participant_id WHERE sl.slice_no = ? AND s.judge_id = ?',
        [j.slice_no, j.id]
      );
      ok(res, { id: j.id, name: j.name, dept: j.dept, slice_no: j.slice_no, total, scored });
    } catch (e) { fail(res, e.message, 500); }
  });

  // ---------- 3. 我负责的名单 ----------
  app.get('/api/judge/list', judgeOnly, async (req, res) => {
    try {
      const j = req.judge;
      const rows = await q(
        `SELECT p.id, p.name, p.student_id, p.college, p.class_name, p.campus,
                sl.slice_no,
                (SELECT COUNT(DISTINCT day_no) FROM gratitude_days d WHERE d.participant_id = p.id) AS days_done,
                s.score_real, s.score_theme, s.score_quality, s.score_text, s.score_creative, s.updated_at,
                (s.score_real + s.score_theme + s.score_quality + s.score_text + s.score_creative) AS my_total
           FROM gratitude_slices sl
           JOIN gratitude_participants p ON p.id = sl.participant_id
           LEFT JOIN gratitude_scores s ON s.participant_id = p.id AND s.judge_id = ?
          WHERE sl.slice_no = ?
          ORDER BY p.student_id`,
        [j.id, j.slice_no]
      );
      const list = rows.map(r => ({
        id: r.id, name: r.name, student_id: r.student_id, college: r.college,
        class_name: r.class_name, campus: r.campus, days_done: r.days_done,
        scored: r.my_total != null, my_total: r.my_total, at: r.updated_at,
      }));
      ok(res, { total: list.length, scored: list.filter(x => x.scored).length, list });
    } catch (e) { fail(res, e.message, 500); }
  });

  // ---------- 4. 打分详情（只能看自己分片的人）----------
  app.get('/api/judge/detail/:pid', judgeOnly, async (req, res) => {
    try {
      const j = req.judge;
      const pid = Number(req.params.pid);
      const inSlice = await q1('SELECT participant_id FROM gratitude_slices WHERE participant_id = ? AND slice_no = ?', [pid, j.slice_no]);
      if (!inSlice) return fail(res, '这个人不在你负责的名单里', 403);
      const p = await q1('SELECT id, name, student_id, college, class_name, campus FROM gratitude_participants WHERE id = ?', [pid]);
      const days = await q('SELECT day_no, log_date FROM gratitude_days WHERE participant_id = ? ORDER BY day_no', [pid]);
      const uploads = await q('SELECT day_no, kind, slot, file_path, file_size, mime_type FROM gratitude_uploads WHERE participant_id = ? ORDER BY day_no, FIELD(slot,\'note\',\'tree\',\'act\'), id', [pid]);
      const mine = await q1(
        'SELECT score_real, score_theme, score_quality, score_text, score_creative, comment, updated_at FROM gratitude_scores WHERE participant_id = ? AND judge_id = ?',
        [pid, j.id]
      );
      ok(res, { participant: p, days, uploads, my_score: mine || null });
    } catch (e) { fail(res, e.message, 500); }
  });

  // ---------- 5. 提交打分 ----------
  app.post('/api/judge/score', judgeOnly, async (req, res) => {
    try {
      const j = req.judge;
      const b = req.body || {};
      const pid = Number(b.participant_id);
      if (!pid) return fail(res, '缺少 participant_id');
      const inSlice = await q1('SELECT participant_id FROM gratitude_slices WHERE participant_id = ? AND slice_no = ?', [pid, j.slice_no]);
      if (!inSlice) return fail(res, '这个人不在你负责的名单里', 403);

      const vals = {};
      for (const [key, , max] of DIMS) {
        let v = Number(b[key]);
        if (!Number.isFinite(v)) v = 0;
        if (v < 0) v = 0;
        if (v > max) v = max;   // 超出上限按满分算，不报错
        
        vals[key] = Math.round(v);
      }
      const comment = String(b.comment || '').slice(0, 500);
      const exists = await q1('SELECT id FROM gratitude_scores WHERE participant_id = ? AND judge_id = ?', [pid, j.id]);
      if (exists) {
        await q(
          `UPDATE gratitude_scores SET score_real=?, score_theme=?, score_quality=?, score_text=?, score_creative=?, comment=?, judge_name=? WHERE id=?`,
          [vals.real, vals.theme, vals.quality, vals.text, vals.creative, comment, j.name, exists.id]
        );
      } else {
        await q(
          `INSERT INTO gratitude_scores (participant_id, judge_id, judge_name, score_real, score_theme, score_quality, score_text, score_creative, comment)
           VALUES (?,?,?,?,?,?,?,?,?)`,
          [pid, j.id, j.name, vals.real, vals.theme, vals.quality, vals.text, vals.creative, comment]
        );
      }
      ok(res, { saved: true, total: vals.real + vals.theme + vals.quality + vals.text + vals.creative });
    } catch (e) { fail(res, e.message, 500); }
  });

  // ---------- 6. 管理端：生成分片 ----------
  app.post('/api/admin/slices/generate', adminOnly, async (req, res) => {
    try {
      const minDays = Number((req.body || {}).min_days || 18);
      const slices = Number((req.body || {}).slices || 6);
      const cfg = await q("SELECT k, v FROM gratitude_config WHERE k IN ('start_date','total_days')");
      const start = (cfg.find(r => r.k === 'start_date') || {}).v || '2026-11-06';

      const eligible = await q(
        `SELECT p.id, p.student_id, COUNT(DISTINCT d.day_no) AS days_done
           FROM gratitude_participants p
           JOIN gratitude_days d ON d.participant_id = p.id
          GROUP BY p.id, p.student_id
         HAVING days_done >= ?
          ORDER BY p.student_id`,
        [minDays]
      );
      if (!eligible.length) return fail(res, '目前没有满足条件的参与者（≥' + minDays + ' 天）');

      const n = eligible.length;
      const base = Math.floor(n / slices);
      const rest = n % slices;
      const dist = {};
      for (let s = 0; s < slices; s++) dist[s + 1] = base + (s < rest ? 1 : 0);
      if ((req.body || {}).dry) {
        return ok(res, { dry: true, eligible: n, slices, dist, min_days: minDays, start_date: start });
      }

      await q('DELETE FROM gratitude_slices');
      let idx = 0;
      const rows = [];
      for (let s = 0; s < slices; s++) {
        const take = base + (s < rest ? 1 : 0);
        dist[s + 1] = take;
        for (let k = 0; k < take; k++) {
          const p = eligible[idx++];
          rows.push([p.id, s + 1, p.student_id]);
        }
      }
      for (const r of rows) {
        await q('INSERT INTO gratitude_slices (participant_id, slice_no, student_id) VALUES (?,?,?)', r);
      }
      ok(res, { eligible: n, slices, dist, min_days: minDays, start_date: start });
    } catch (e) { fail(res, e.message, 500); }
  });

  app.get('/api/admin/slices', adminOnly, async (req, res) => {
    try {
      const rows = await q(
        `SELECT sl.slice_no, COUNT(*) AS n,
                GROUP_CONCAT(CONCAT(p.name,'(',p.student_id,')') ORDER BY p.student_id SEPARATOR '、') AS people
           FROM gratitude_slices sl JOIN gratitude_participants p ON p.id = sl.participant_id
          GROUP BY sl.slice_no ORDER BY sl.slice_no`
      );
      ok(res, { total: rows.reduce((a, r) => a + r.n, 0), slices: rows });
    } catch (e) { fail(res, e.message, 500); }
  });

  // ---------- 7. 管理端：评委进度 ----------
  app.get('/api/admin/judge-progress', adminOnly, async (req, res) => {
    try {
      const judges = await q(
        `SELECT j.id, j.dept, j.name, j.student_id, j.slice_no,
                (SELECT COUNT(*) FROM gratitude_scores s WHERE s.judge_id = j.id) AS scored
           FROM gratitude_judges j WHERE j.slice_no IS NOT NULL
          ORDER BY j.slice_no, j.name`
      );
      const perSlice = {};
      const sl = await q('SELECT slice_no, COUNT(*) n FROM gratitude_slices GROUP BY slice_no');
      for (const r of sl) perSlice[r.slice_no] = r.n;
      ok(res, {
        judges: judges.map(j => ({ ...j, slice_total: perSlice[j.slice_no] || 0 })),
        slice_total: perSlice,
      });
    } catch (e) { fail(res, e.message, 500); }
  });

  // ---------- 8. 管理端：排名（裁极值 + 补卡扣分）----------
  async function computeRanking(minDays = 18) {
    const start = ((await q1("SELECT v FROM gratitude_config WHERE k='start_date'")) || {}).v || '2026-11-06';
    const rows = await q(
      `SELECT p.id, p.name, p.student_id, p.college, p.class_name, p.campus,
              (SELECT COUNT(DISTINCT day_no) FROM gratitude_days d WHERE d.participant_id = p.id) AS days_done,
              (SELECT COUNT(*) FROM gratitude_days d WHERE d.participant_id = p.id
                 AND d.log_date <> DATE_ADD(?, INTERVAL d.day_no - 1 DAY)) AS makeup,
              (SELECT COUNT(*) FROM gratitude_scores s WHERE s.participant_id = p.id) AS judge_count
         FROM gratitude_participants p
        HAVING days_done >= ?
         ORDER BY p.student_id`,
      [start, minDays]
    );
    const scores = await q(
      `SELECT participant_id, judge_id, judge_name,
              (COALESCE(score_real,0)+COALESCE(score_theme,0)+COALESCE(score_quality,0)+COALESCE(score_text,0)+COALESCE(score_creative,0)) AS total
         FROM gratitude_scores`
    );
    const byP = {};
    for (const s of scores) {
      (byP[s.participant_id] = byP[s.participant_id] || []).push(s);
    }
    const list = rows.map(r => {
      const arr = (byP[r.id] || []).map(x => Number(x.total)).sort((a, b) => a - b);
      let avg = 0, trimmed = false;
      if (arr.length >= 3) {
        const cut = arr.slice(1, -1);
        avg = cut.reduce((a, b) => a + b, 0) / cut.length;
        trimmed = true;
      } else if (arr.length > 0) {
        avg = arr.reduce((a, b) => a + b, 0) / arr.length;
      }
      const deduct = 2 * Number(r.makeup || 0);
      const final = Math.max(0, +(avg - deduct).toFixed(2));
      return {
        id: r.id, name: r.name, student_id: r.student_id, campus: r.campus,
        college: r.college, class_name: r.class_name,
        days_done: r.days_done, makeup: Number(r.makeup || 0),
        judge_count: arr.length, trimmed,
        avg_raw: +avg.toFixed(2), deduct, final,
      };
    });
    list.sort((a, b) => (b.final - a.final) || (b.days_done - a.days_done) || a.student_id.localeCompare(b.student_id));
    list.forEach((x, i) => { x.rank = i + 1; });
    return list;
  }

  app.get('/api/admin/ranking', adminOnly, async (req, res) => {
    try {
      const minDays = Number(req.query.min_days || 18);
      const list = await computeRanking(minDays);
      const scored = list.filter(x => x.judge_count > 0);
      ok(res, {
        min_days: minDays,
        total: list.length,
        scored: scored.length,
        top: list.slice(0, 20),
        list,
      });
    } catch (e) { fail(res, e.message, 500); }
  });

  // ---------- 9. 管理端：综测证明名单 ----------
  app.get('/api/admin/cert-list', adminOnly, async (req, res) => {
    try {
      const minDays = Number(req.query.min_days || 18);
      const rows = await q(
        `SELECT p.id, p.name, p.student_id, p.college, p.class_name, p.campus,
                (SELECT COUNT(DISTINCT day_no) FROM gratitude_days d WHERE d.participant_id = p.id) AS days_done,
                (SELECT COUNT(*) FROM gratitude_uploads u WHERE u.participant_id = p.id AND u.day_no = 21 AND u.kind = 'image') AS d21_img,
                (SELECT COUNT(*) FROM gratitude_uploads u WHERE u.participant_id = p.id AND u.day_no = 21 AND u.kind IN ('video','audio')) AS d21_media
           FROM gratitude_participants p
          HAVING days_done >= ? AND d21_img >= 1 AND d21_media >= 1
          ORDER BY p.campus, p.student_id`,
        [minDays]
      );
      ok(res, { min_days: minDays, total: rows.length, list: rows });
    } catch (e) { fail(res, e.message, 500); }
  });

  // ---------- 9.5 管理端：评分明细导出 ----------
  app.get('/api/admin/scores-detail/export', adminOnly, async (req, res) => {
    try {
      const ExcelJS = ctx.ExcelJS;
      const rows = await q(
        `SELECT s.id, s.participant_id, s.judge_id, s.judge_name,
                s.score_real, s.score_theme, s.score_quality, s.score_text, s.score_creative,
                s.comment, s.created_at, s.updated_at,
                (COALESCE(s.score_real,0)+COALESCE(s.score_theme,0)+COALESCE(s.score_quality,0)
                 +COALESCE(s.score_text,0)+COALESCE(s.score_creative,0)) AS total,
                p.name, p.student_id, p.college, p.class_name, p.campus,
                (SELECT COUNT(DISTINCT day_no) FROM gratitude_days d WHERE d.participant_id = p.id) AS days_done,
                j.dept AS judge_dept, j.name AS judge_real_name
           FROM gratitude_scores s
           JOIN gratitude_participants p ON p.id = s.participant_id
           LEFT JOIN gratitude_judges j ON j.id = s.judge_id
          ORDER BY p.campus, p.student_id, s.judge_name`
      );
      const wb = new ExcelJS.Workbook();
      wb.creator = '21天感恩成长记';


      const list = await computeRanking(Number(req.query.min_days || 18));
      const ws2 = wb.addWorksheet('按人汇总');
      ws2.columns = [
        { header: '名次', key: 'rank', width: 8 },
        { header: '学号', key: 'student_id', width: 18 },
        { header: '姓名', key: 'name', width: 12 },
        { header: '校区', key: 'campus', width: 12 },
        { header: '班级', key: 'class_name', width: 16 },
        { header: '打卡天数', key: 'days_done', width: 10 },
        { header: '参评人数', key: 'judge_count', width: 10 },
        { header: '裁极值均分', key: 'avg_raw', width: 12 },
        { header: '补卡次数', key: 'makeup', width: 10 },
        { header: '补卡扣分', key: 'deduct', width: 10 },
        { header: '最终得分', key: 'final', width: 10 },
      ];
      for (const x of list) ws2.addRow(x);
      ws2.getRow(1).font = { bold: true };

      // ===== 每位评委一个工作表 =====
      const judges = await q(
        `SELECT j.id, j.name, j.dept, j.role, j.slice_no,
                (SELECT COUNT(*) FROM gratitude_slices sl WHERE sl.slice_no = j.slice_no) AS expect_n
           FROM gratitude_judges j
          ORDER BY j.dept, j.id`
      );
      const byJudge = new Map();
      for (const r of rows) {
        if (!byJudge.has(r.judge_id)) byJudge.set(r.judge_id, []);
        byJudge.get(r.judge_id).push(r);
      }
      const HEAD = ['序号','学号','姓名','校区','学院','班级','打卡天数','真实性(30)','主题契合(25)','素材质量(15)','文字完整(15)','创意性(15)','单条总分','评语','评分时间'];
      const WIDTHS = [7,18,12,12,22,16,10,12,13,12,12,11,11,30,20];
      const usedNames = new Set(['按人汇总']);
      for (const jd of judges) {
        let sheetName = String(jd.name || '未知').replace(/[\\\/\?\*\[\]:]/g, '').slice(0, 26);
        if (usedNames.has(sheetName)) sheetName = (sheetName + jd.dept).slice(0, 26);
        let n = 2;
        while (usedNames.has(sheetName)) sheetName = (sheetName.slice(0, 24) + n++);
        usedNames.add(sheetName);

        const mine = (byJudge.get(jd.id) || []).slice().sort(
          (a, b) => String(a.campus).localeCompare(String(b.campus)) || String(a.student_id).localeCompare(String(b.student_id))
        );
        const w = wb.addWorksheet(sheetName, { views: [{ state: 'frozen', ySplit: 3 }] });
        w.mergeCells(1, 1, 1, 15);
        const t = w.getCell(1, 1);
        t.value = `评委：${jd.name}　部门：${jd.dept}　分片：第 ${jd.slice_no ?? '-'} 片　应评 ${jd.expect_n || 0} 人　已评 ${mine.length} 人`;
        t.font = { bold: true, size: 12 };
        t.alignment = { vertical: 'middle' };
        w.getRow(1).height = 22;
        const hr = w.addRow(HEAD);
        hr.font = { bold: true };
        hr.alignment = { horizontal: 'center' };
        for (let ci = 1; ci <= WIDTHS.length; ci++) w.getColumn(ci).width = WIDTHS[ci - 1];
        mine.forEach((r, k) => {
          w.addRow([
            k + 1, r.student_id, r.name, r.campus, r.college, r.class_name, r.days_done,
            r.score_real, r.score_theme, r.score_quality, r.score_text, r.score_creative,
            r.total, r.comment || '',
            r.updated_at ? new Date(r.updated_at).toLocaleString('zh-CN') : '',
          ]);
        });
        w.autoFilter = { from: { row: 2, column: 1 }, to: { row: 2, column: 15 } };
      }

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename="scores-by-judge.xlsx"');
      await wb.xlsx.write(res);
      res.end();
    } catch (e) { fail(res, e.message, 500); }
  });

  // ---------- 10. 管理端：榜单导出 ----------
  app.get('/api/admin/ranking/export', adminOnly, async (req, res) => {
    try {
      const ExcelJS = ctx.ExcelJS;
      const list = await computeRanking(Number(req.query.min_days || 18));
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('总分排名');
      ws.columns = [
        { header: '名次', key: 'rank', width: 8 },
        { header: '姓名', key: 'name', width: 12 },
        { header: '学号', key: 'student_id', width: 18 },
        { header: '校区', key: 'campus', width: 12 },
        { header: '学院', key: 'college', width: 22 },
        { header: '班级', key: 'class_name', width: 16 },
        { header: '打卡天数', key: 'days_done', width: 12 },
        { header: '补卡次数', key: 'makeup', width: 12 },
        { header: '参评人数', key: 'judge_count', width: 12 },
        { header: '裁极值均分', key: 'avg_raw', width: 14 },
        { header: '补卡扣分', key: 'deduct', width: 12 },
        { header: '最终得分', key: 'final', width: 12 },
      ];
      for (const x of list) ws.addRow(x);
      ws.getRow(1).font = { bold: true };
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename="ranking.xlsx"');
      await wb.xlsx.write(res);
      res.end();
    } catch (e) { fail(res, e.message, 500); }
  });
}
