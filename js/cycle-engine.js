
const PILL_CYCLE_DAYS = 21;
/* Our Memories V10.8.0 — Period Backdate Fix */
const PERIOD_CYCLE_LOCAL_KEY = 'ourMemories.periodCycles.v10.2';
const PILL_CYCLE_LOCAL_KEY = 'ourMemories.pillCycles.v10.5.2';
const PERIOD_CYCLE_MAX_OPEN_DAYS = 14;

function cycleDateLabel(date){
  return isISODate(date) ? fmt(date) : '—';
}


function isMissingTableError(error, tableName){
  if(!error) return false;
  const message = String(error.message || '');
  return error.code === 'PGRST205'
    || error.code === '42P01'
    || message.includes(`public.${tableName}`)
    || message.includes(`'${tableName}'`);
}

function normalizeCycleRows(rows){
  return (rows || [])
    .map(row => ({
      id: row.id,
      start: row.start_date || row.start,
      end: row.end_date || row.end || null,
      note: row.note || '',
      created_at: row.created_at || ''
    }))
    .filter(row => isISODate(row.start))
    .sort((a,b) => b.start.localeCompare(a.start));
}

async function getPeriodCycles(){
  if(db){
    const {data, error} = await db
      .from('period_cycles')
      .select('*')
      .eq('space_id', CLOUD_SPACE_ID)
      .order('start_date', {ascending:false});

    if(!error){
      const cloudRows = normalizeCycleRows(data);
      saveJSON(PERIOD_CYCLE_LOCAL_KEY, cloudRows);
      return cloudRows;
    }

    if(!isMissingTableError(error, 'period_cycles')){
      console.warn('period_cycles read failed; using cached data', error);
    }
  }

  const local = loadJSON(PERIOD_CYCLE_LOCAL_KEY, []);
  if(local.length) return normalizeCycleRows(local);

  // Compatibility: completed history still lives in period_records.
  const oldRecords = await getPeriodRecords();
  return normalizeCycleRows(oldRecords.map(r => ({
    id: r.id,
    start_date: r.start,
    end_date: r.end,
    note: r.note || ''
  })));
}

async function getActivePeriodCycle(){
  const cycles = await getPeriodCycles();
  return cycles.find(cycle => !cycle.end) || null;
}

async function createPeriodCycle(startDate=todayISO()){
  validatePeriodStartDate(startDate);
  const current = await getActivePeriodCycle();
  if(current){
    throw new Error(`目前已有從 ${fmt(current.start)} 開始、尚未結束的經期。`);
  }

  const payload = {
    start_date: startDate,
    end_date: null,
    note: '由 Cycle Engine 建立'
  };

  if(db){
    const {data, error} = await db
      .from('period_cycles')
      .insert({...payload, space_id:CLOUD_SPACE_ID})
      .select()
      .single();

    if(!error){
      const record = normalizeCycleRows([data])[0];
      const cached = loadJSON(PERIOD_CYCLE_LOCAL_KEY, []);
      saveJSON(
        PERIOD_CYCLE_LOCAL_KEY,
        [record, ...cached.filter(item => String(item.id) !== String(record.id))].slice(0,100)
      );
      return record;
    }

    if(!isMissingTableError(error, 'period_cycles')) throw error;
    console.warn('period_cycles is not installed; storing active cycle locally until SQL migration is applied.');
  }

  const cycles = loadJSON(PERIOD_CYCLE_LOCAL_KEY, []);
  const record = {
    id:`local-${Date.now()}`,
    start:payload.start_date,
    end:null,
    note:'本機暫存：等待 period_cycles migration'
  };
  cycles.unshift(record);
  saveJSON(PERIOD_CYCLE_LOCAL_KEY, cycles.slice(0,100));
  return record;
}


function validatePeriodStartDate(startDate){
  if(!isISODate(startDate)) throw new Error('請選擇正確的經期開始日期。');
  const diff = dayDiff(todayISO(), startDate);
  if(diff < 0) throw new Error('經期開始日不能晚於今天。');
  if(diff > PERIOD_CYCLE_MAX_OPEN_DAYS) throw new Error(`目前最多可回溯 ${PERIOD_CYCLE_MAX_OPEN_DAYS} 天。`);
  return startDate;
}

async function syncAutoPillCycleAfterPeriodStartChange(oldStart, newStart){
  if(!db || !isISODate(oldStart) || !isISODate(newStart) || oldStart === newStart) return;
  const oldAutoStart = addDaysISO(oldStart, 4);
  const newAutoStart = addDaysISO(newStart, 4);
  const {data, error} = await db
    .from('pill_cycles')
    .select('*')
    .eq('space_id', CLOUD_SPACE_ID)
    .eq('start_date', oldAutoStart)
    .eq('note', '由經期 Day 5 自動建立')
    .maybeSingle();
  if(error){
    console.warn('auto pill cycle lookup failed while changing period start', error);
    return;
  }
  if(!data) return; // 手動設定過的服藥週期不動。

  const {error:updateError} = await db
    .from('pill_cycles')
    .update({start_date:newAutoStart})
    .eq('id', data.id)
    .eq('space_id', CLOUD_SPACE_ID);
  if(updateError){
    console.warn('auto pill cycle resync failed; keeping existing pill cycle', updateError);
  }
}

async function updateActivePeriodCycleStart(startDate){
  validatePeriodStartDate(startDate);
  const current = await getActivePeriodCycle();
  if(!current) throw new Error('目前沒有進行中的經期。');
  if(current.start === startDate) return current;

  // 若已有本次經期的每日紀錄，開始日不能改到紀錄日期之後。
  if(db && !String(current.id).startsWith('local-')){
    const {data:logs, error:logsError} = await db
      .from('period_daily_logs')
      .select('log_date')
      .eq('space_id', CLOUD_SPACE_ID)
      .eq('cycle_id', current.id)
      .order('log_date', {ascending:true})
      .limit(1);
    if(!logsError && logs?.[0]?.log_date && dayDiff(logs[0].log_date, startDate) < 0){
      throw new Error(`開始日不能晚於已登記的 ${fmt(logs[0].log_date)} 狀況紀錄。`);
    }

    const {data, error} = await db
      .from('period_cycles')
      .update({start_date:startDate, updated_at:new Date().toISOString()})
      .eq('id', current.id)
      .eq('space_id', CLOUD_SPACE_ID)
      .select()
      .single();
    if(error) throw error;
    await syncAutoPillCycleAfterPeriodStartChange(current.start, startDate);
    const updated = normalizeCycleRows([data])[0];
    const cached = loadJSON(PERIOD_CYCLE_LOCAL_KEY, []);
    saveJSON(PERIOD_CYCLE_LOCAL_KEY, cached.map(item => String(item.id) === String(current.id) ? updated : item));
    return updated;
  }

  const cached = loadJSON(PERIOD_CYCLE_LOCAL_KEY, []);
  const target = cached.find(item => String(item.id) === String(current.id));
  if(target) target.start = startDate;
  saveJSON(PERIOD_CYCLE_LOCAL_KEY, cached);
  return {...current, start:startDate};
}

async function endPeriodCycle(endDate=todayISO()){
  const current = await getActivePeriodCycle();
  if(!current) throw new Error('目前沒有進行中的經期。');
  if(dayDiff(endDate, current.start) < 0) throw new Error('結束日不能早於開始日。');

  let cloudCycleUpdated = false;

  if(db && !String(current.id).startsWith('local-')){
    const {error} = await db
      .from('period_cycles')
      .update({end_date:endDate, updated_at:new Date().toISOString()})
      .eq('id', current.id)
      .eq('space_id', CLOUD_SPACE_ID);

    if(!error){
      cloudCycleUpdated = true;
    }else if(!isMissingTableError(error, 'period_cycles')){
      throw error;
    }
  }

  const cycles = loadJSON(PERIOD_CYCLE_LOCAL_KEY, []);
  const target = cycles.find(c => String(c.id) === String(current.id));
  if(target){
    target.end = endDate;
    target.note = cloudCycleUpdated ? target.note : '本機完成；已同步至 period_records';
  }else{
    cycles.unshift({...current, end:endDate});
  }
  saveJSON(PERIOD_CYCLE_LOCAL_KEY, cycles.slice(0,100));

  // period_records is the long-term completed-history table used by the existing project.
  if(db){
    const {error: historyError} = await db
      .from('period_records')
      .upsert({
        space_id:CLOUD_SPACE_ID,
        start_date:current.start,
        end_date:endDate,
        note:current.note || '由 Cycle Engine 完成'
      }, {
        onConflict:'space_id,start_date,end_date'
      });

    if(historyError) throw historyError;
  }

  return {...current, end:endDate};
}

async function getCycleEngineState(){
  const cycles = await getPeriodCycles();
  const active = cycles.find(c => !c.end) || null;
  const today = todayISO();

  if(active){
    const day = dayDiff(today, active.start) + 1;
    return {
      active,
      day: Math.max(1, day),
      cycles,
      status: 'active'
    };
  }

  const completed = cycles.filter(c => c.end);
  const starts = completed.map(c => c.start).sort();
  const cycleLength = getCycleLength(completed.map(c => ({start:c.start,end:c.end})));
  const latest = completed[0] || null;
  const nextStart = latest ? addDaysISO(latest.start, cycleLength) : null;

  return {
    active:null,
    day:null,
    cycles,
    status:'idle',
    cycleLength,
    nextStart
  };
}



function normalizePillCycleRows(rows){
  return (rows || [])
    .map(row => ({
      id: row.id,
      start: row.start_date || row.start,
      note: row.note || '',
      created_at: row.created_at || ''
    }))
    .filter(row => isISODate(row.start))
    .sort((a,b) => b.start.localeCompare(a.start));
}

async function getPillCycles(){
  if(db){
    const {data, error} = await db
      .from('pill_cycles')
      .select('*')
      .eq('space_id', CLOUD_SPACE_ID)
      .order('start_date', {ascending:false});

    if(!error) return normalizePillCycleRows(data);
    console.warn('pill_cycles unavailable; using local/fallback mode', error);
  }

  return normalizePillCycleRows(loadJSON(PILL_CYCLE_LOCAL_KEY, []));
}

async function setPillCycleStart(startDate){
  if(!isISODate(startDate)) throw new Error('請選擇正確的服藥開始日。');
  if(dayDiff(todayISO(), startDate) < 0) throw new Error('服藥開始日不能晚於今天。');

  const payload = {
    start_date: startDate,
    note: '依實際服藥紀錄設定'
  };

  if(db){
    const {data, error} = await db
      .from('pill_cycles')
      .upsert({...payload, space_id:CLOUD_SPACE_ID}, {
        onConflict:'space_id,start_date'
      })
      .select()
      .single();

    if(error) throw error;
    return normalizePillCycleRows([data])[0];
  }

  const rows = loadJSON(PILL_CYCLE_LOCAL_KEY, []);
  const rest = rows.filter(row => (row.start_date || row.start) !== startDate);
  rest.unshift({id:Date.now(), start:startDate, note:payload.note, created_at:new Date().toISOString()});
  saveJSON(PILL_CYCLE_LOCAL_KEY, rest.slice(0,50));
  return normalizePillCycleRows(rest)[0];
}

async function setPillCycleStartFromUI(){
  const input = $('#pillCycleStartDate');
  const startDate = input?.value;

  if(!startDate){
    toast('請先選擇實際開始吃藥的日期');
    return;
  }

  const button = $('#pillCycleSaveBtn');
  if(button){
    button.disabled = true;
    button.textContent = '儲存中…';
  }

  try{
    await setPillCycleStart(startDate);
    toast(`已將 ${fmt(startDate)} 設為本輪避孕藥 Day 1`);
    await renderPeriod();
    await renderDashboard();
  }catch(error){
    console.error('pill cycle save failed', error);
    toast(error?.message || '無法儲存避孕藥週期');
  }finally{
    if(button){
      button.disabled = false;
      button.textContent = '💊 儲存實際服藥起始日';
    }
  }
}

async function ensureAutoPillCycleStart(startDate){
  if(!isISODate(startDate)) throw new Error('自動服藥起始日格式錯誤');
  const payload = { start_date:startDate, note:'由經期 Day 5 自動建立' };
  if(db){
    const {data,error}=await db.from('pill_cycles')
      .upsert({...payload,space_id:CLOUD_SPACE_ID},{onConflict:'space_id,start_date'})
      .select().single();
    if(error) throw error;
    return normalizePillCycleRows([data])[0];
  }
  const rows=loadJSON(PILL_CYCLE_LOCAL_KEY,[]);
  const rest=rows.filter(row=>(row.start_date||row.start)!==startDate);
  rest.unshift({id:Date.now(),start:startDate,note:payload.note,created_at:new Date().toISOString()});
  saveJSON(PILL_CYCLE_LOCAL_KEY,rest.slice(0,50));
  return normalizePillCycleRows(rest)[0];
}

async function getPillEngineState(){
  const today = todayISO();
  let pillCycles = await getPillCycles();
  let explicit = pillCycles
    .filter(row => isISODate(row.start) && dayDiff(today, row.start) >= 0)
    .sort((a,b) => b.start.localeCompare(a.start))[0] || null;

  const periodState = await getCycleEngineState();
  const activePeriod = periodState.active || null;
  const periodDay = periodState.day || null;
  const scheduledStart = activePeriod ? addDaysISO(activePeriod.start, 4) : null;
  const explicitBelongsToCurrentPeriod = !!(explicit && activePeriod && explicit.start >= activePeriod.start);

  // 新經期已開始、上一輪避孕藥已完成時，下一輪改由本次經期 Day 5 接手。
  if(activePeriod && !explicitBelongsToCurrentPeriod){
    if(periodDay !== null && periodDay < 5){
      return {
        status: periodDay === 4 ? 'preparing' : 'waiting_next',
        pillDay:null,
        periodDay,
        pillStart:scheduledStart,
        source:'period_pending',
        cycle:activePeriod,
        shouldRemind:false,
        title: periodDay === 4 ? '明天開始新一輪' : '等待下一輪開始',
        detail: periodDay === 4
          ? `依本次經期紀錄，明天 ${fmt(scheduledStart)} 為 Day 5，將自動開啟新一輪服藥提醒。`
          : `本次經期 Day ${periodDay}；預計 ${fmt(scheduledStart)} 起進入下一輪。`
      };
    }

    if(periodDay !== null && periodDay >= 5 && scheduledStart){
      explicit = await ensureAutoPillCycleStart(scheduledStart);
      pillCycles = await getPillCycles();
    }
  }

  if(!explicit){
    return {
      status:'waiting', pillDay:null, periodDay, pillStart:scheduledStart,
      source:scheduledStart?'period_pending':'none', cycle:activePeriod,
      shouldRemind:false, title:'尚未設定服藥週期',
      detail:scheduledStart ? `預計 ${fmt(scheduledStart)} 為下一輪 Day 1。` : '等待下一次經期或手動設定實際服藥 Day 1。'
    };
  }

  const pillStart = explicit.start;
  const pillDay = dayDiff(today, pillStart) + 1;

  if(pillDay >= 1 && pillDay <= PILL_CYCLE_DAYS){
    return {
      status:'reminding', pillDay, periodDay, pillStart,
      source: explicit.note === '由經期 Day 5 自動建立' ? 'period_auto' : 'pill_cycles',
      cycle:explicit, shouldRemind:true,
      title:`避孕藥第 ${pillDay}/${PILL_CYCLE_DAYS} 天`,
      detail:`本輪 Day 1：${fmt(pillStart)}。今晚 21:00 提醒；實際服用仍以醫師與藥袋指示為準。`
    };
  }

  return {
    status:'completed', pillDay:PILL_CYCLE_DAYS, actualDay:pillDay, periodDay, pillStart,
    source:'pill_cycles', cycle:explicit, shouldRemind:false,
    title:`本輪 ${PILL_CYCLE_DAYS} 天提醒已完成`,
    detail:`本輪從 ${fmt(pillStart)} 開始，已完成 ${PILL_CYCLE_DAYS} 天；等待下一次經期進入 Day 5，或手動設定下一輪開始日。`
  };
}
function openPeriodStartModal(){
  const existing = window.__cycleEngineLastState?.active || null;
  const initial = existing?.start || $('#periodLogDate')?.value || todayISO();
  const minDate = addDaysISO(todayISO(), -PERIOD_CYCLE_MAX_OPEN_DAYS);
  const modal = document.createElement('div');
  modal.className = 'cycle-modal-backdrop';
  modal.id = 'periodStartModal';
  modal.innerHTML = `
    <div class="cycle-modal" role="dialog" aria-modal="true" aria-labelledby="periodStartModalTitle">
      <button type="button" class="cycle-modal-close" aria-label="關閉">×</button>
      <div class="cycle-modal-icon">🩸</div>
      <h3 id="periodStartModalTitle">${existing ? '修改本次經期開始日' : '登記本次經期開始日'}</h3>
      <p>${existing ? '如果當天忘記登記，可以把 Day 1 改回真正開始的日期。' : '預設今天，也可以快速選昨天或回溯補登。'}</p>
      <div class="period-date-quick-actions">
        <button type="button" data-period-date="yesterday">昨天</button>
        <button type="button" data-period-date="today">今天</button>
      </div>
      <label class="cycle-modal-field">
        <span>經期 Day 1</span>
        <input id="periodStartModalDate" type="date" value="${initial}" min="${minDate}" max="${todayISO()}">
      </label>
      <small class="cycle-modal-note">最多可回溯 ${PERIOD_CYCLE_MAX_OPEN_DAYS} 天，不能選未來日期。</small>
      <div class="cycle-modal-actions">
        <button type="button" class="ghost-inline" data-period-action="cancel">取消</button>
        <button type="button" data-period-action="save">${existing ? '儲存修改' : '確認開始經期'}</button>
      </div>
    </div>`;
  document.body.appendChild(modal);

  const input = modal.querySelector('#periodStartModalDate');
  const close = ()=>modal.remove();
  modal.querySelector('.cycle-modal-close')?.addEventListener('click', close);
  modal.querySelector('[data-period-action="cancel"]')?.addEventListener('click', close);
  modal.addEventListener('click', e=>{ if(e.target === modal) close(); });
  modal.querySelector('[data-period-date="today"]')?.addEventListener('click', ()=>{ input.value = todayISO(); });
  modal.querySelector('[data-period-date="yesterday"]')?.addEventListener('click', ()=>{ input.value = addDaysISO(todayISO(), -1); });

  modal.querySelector('[data-period-action="save"]')?.addEventListener('click', async e=>{
    const button = e.currentTarget;
    const date = input.value;
    button.disabled = true;
    button.textContent = '儲存中…';
    try{
      validatePeriodStartDate(date);
      if(existing){
        await updateActivePeriodCycleStart(date);
        toast(`已將本次經期 Day 1 修改為 ${fmt(date)}`);
      }else{
        await createPeriodCycle(date);
        if($('#periodLogHas')) $('#periodLogHas').value = 'yes';
        toast(`已將 ${fmt(date)} 設為本次經期 Day 1`);
      }
      if($('#periodLogDate') && dayDiff($('#periodLogDate').value || todayISO(), date) < 0){
        $('#periodLogDate').value = date;
      }
      close();
      await renderPeriod();
      await renderDashboard();
      if(!existing && date === todayISO()){
        setTimeout(() => window.showTodayBrief?.({force:true, onlyTypes:['period_start']}), 350);
      }
    }catch(error){
      console.error('period start date save failed', error);
      toast(error?.message || '無法儲存經期開始日');
      button.disabled = false;
      button.textContent = existing ? '儲存修改' : '確認開始經期';
    }
  });
}

async function startCycleFromUI(){
  openPeriodStartModal();
}

function openPeriodEndModal(){
  const active = window.__cycleEngineLastState?.active || null;
  if(!active){ toast('目前沒有進行中的經期。'); return; }
  const modal = document.createElement('div');
  modal.className = 'cycle-modal-backdrop';
  modal.id = 'periodEndModal';
  modal.innerHTML = `
    <div class="cycle-modal" role="dialog" aria-modal="true" aria-labelledby="periodEndModalTitle">
      <button type="button" class="cycle-modal-close" aria-label="關閉">×</button>
      <div class="cycle-modal-icon">✅</div>
      <h3 id="periodEndModalTitle">登記本次經期結束日</h3>
      <p>如果今天才確認昨天已經完全結束，可以直接把昨天設成最後一天，不會多算一天。</p>
      <div class="period-date-quick-actions">
        <button type="button" data-period-end-date="yesterday">昨天</button>
        <button type="button" data-period-end-date="today">今天</button>
      </div>
      <label class="cycle-modal-field">
        <span>實際最後一天</span>
        <input id="periodEndModalDate" type="date" value="${todayISO()}" min="${active.start}" max="${todayISO()}">
      </label>
      <small class="cycle-modal-note">可回溯到本次經期 Day 1；不能早於開始日，也不能選未來日期。</small>
      <div class="cycle-modal-actions">
        <button type="button" class="ghost-inline" data-period-end-action="cancel">取消</button>
        <button type="button" data-period-end-action="save">確認結束經期</button>
      </div>
    </div>`;
  document.body.appendChild(modal);
  const input = modal.querySelector('#periodEndModalDate');
  const close = ()=>modal.remove();
  modal.querySelector('.cycle-modal-close')?.addEventListener('click', close);
  modal.querySelector('[data-period-end-action="cancel"]')?.addEventListener('click', close);
  modal.addEventListener('click', e=>{ if(e.target === modal) close(); });
  modal.querySelector('[data-period-end-date="today"]')?.addEventListener('click', ()=>{ input.value=todayISO(); });
  modal.querySelector('[data-period-end-date="yesterday"]')?.addEventListener('click', ()=>{
    const yesterday=addDaysISO(todayISO(),-1);
    input.value = dayDiff(yesterday, active.start) >= 0 ? yesterday : active.start;
  });
  modal.querySelector('[data-period-end-action="save"]')?.addEventListener('click', async e=>{
    const button=e.currentTarget;
    const date=input.value;
    button.disabled=true; button.textContent='儲存中…';
    try{
      if(!date) throw new Error('請選擇經期最後一天。');
      if(dayDiff(date, active.start)<0) throw new Error('結束日不能早於開始日。');
      if(dayDiff(todayISO(), date)<0) throw new Error('結束日不能選未來日期。');
      await endPeriodCycle(date);
      toast(`本次經期已結束於 ${fmt(date)}`);
      close();
      await renderPeriod();
      await renderDashboard();
    }catch(err){
      console.error('end cycle failed',err);
      toast(err?.message || '無法結束經期');
      button.disabled=false; button.textContent='確認結束經期';
    }
  });
}

async function endCycleFromUI(){
  openPeriodEndModal();
}

// Override: daily logs are attached to the active cycle and never create a new Day 1.
async function savePeriodDailyLog(){
  const button = $('#periodDailyLogBtn');
  const state = await getCycleEngineState();
  if(!state.active){
    toast('請先登記本次經期開始日，再儲存當天狀況。');
    return;
  }

  const date = $('#periodLogDate')?.value || todayISO();
  if(dayDiff(date, state.active.start) < 0){
    toast('紀錄日期不能早於本次經期開始日。');
    return;
  }

  const payload = {
    cycle_id: state.active.id,
    log_date: date,
    has_period: true,
    flow: $('#periodLogFlow')?.value || '',
    pain: Number($('#periodLogPain')?.value || 0),
    mood: $('#periodLogMood')?.value || '',
    symptoms: $('#periodLogSymptoms')?.value.trim() || '',
    note: $('#periodLogNote')?.value.trim() || ''
  };

  if(button){ button.disabled = true; button.textContent = '儲存中…'; }

  try{
    if(db){
      let {error} = await db
        .from('period_daily_logs')
        .upsert({...payload, space_id:CLOUD_SPACE_ID}, {
          onConflict:'space_id,log_date'
        });

      // Compatibility with installations that have not added cycle_id yet.
      if(error && (
        error.code === 'PGRST204'
        || String(error.message || '').includes('cycle_id')
      )){
        const compatibilityPayload = {...payload, space_id:CLOUD_SPACE_ID};
        delete compatibilityPayload.cycle_id;
        const retry = await db
          .from('period_daily_logs')
          .upsert(compatibilityPayload, {
            onConflict:'space_id,log_date'
          });
        error = retry.error;
      }

      if(error) throw error;
    }else{
      const logs = loadJSON(PERIOD_DAILY_LOG_KEY, []);
      const rest = logs.filter(l => l.date !== date);
      rest.unshift({
        id:Date.now(),
        date,
        cycle_id:state.active.id,
        has_period:true,
        flow:payload.flow,
        pain:payload.pain,
        mood:payload.mood,
        symptoms:payload.symptoms,
        note:payload.note
      });
      saveJSON(PERIOD_DAILY_LOG_KEY, rest.slice(0,300));
    }

    toast(`已儲存本次經期 Day ${dayDiff(date,state.active.start)+1}`);
    await renderPeriod();
    await renderDashboard();
  }catch(e){
    console.error('cycle daily log save failed', e);
    toast(e?.message || '當天狀況沒有寫入成功');
  }finally{
    if(button){ button.disabled = false; button.textContent = '儲存當天狀況'; }
  }
}

async function getRecordedPeriodState(){
  const state = await getCycleEngineState();
  const logs = await getPeriodDailyLogs();
  if(!state.active){
    return {active:false, day:null, start:null, end:null, logs};
  }
  return {
    active:true,
    day:state.day,
    start:state.active.start,
    end:null,
    cycleId:state.active.id,
    logs
  };
}

async function getPeriodPrediction(){
  const cycles = await getPeriodCycles();
  const completed = cycles.filter(c => c.end);
  const records = completed.map(c => ({
    id:c.id,
    start:c.start,
    end:c.end,
    note:c.note || ''
  }));
  const cycle = getCycleLength(records);
  const avgDays = averagePeriodDays(records);
  const active = cycles.find(c => !c.end) || null;

  if(active){
    return {
      records,
      cycle,
      avgDays,
      nextStart:null,
      nextEnd:null,
      warningDays:null,
      activeCycle:active
    };
  }

  const latest = completed[0] || null;
  const nextStart = latest ? addDaysISO(latest.start, cycle) : null;
  return {
    records,
    cycle,
    avgDays,
    nextStart,
    nextEnd: nextStart ? addDaysISO(nextStart, Math.max(1,avgDays-1)) : null,
    warningDays: nextStart ? dayDiff(nextStart,todayISO()) : null,
    activeCycle:null
  };
}

async function renderCycleControls(state){
  window.__cycleEngineLastState = state;
  const panel = $('#cycleStatusPanel');
  const badge = $('#cycleStatusBadge');
  const startBtn = $('#periodCycleStartBtn');
  const endBtn = $('#periodCycleEndBtn');
  const hint = $('#cycleLogHint');
  const dailyBtn = $('#periodDailyLogBtn');

  if(state.active){
    if(badge) badge.textContent = `Day ${state.day}`;
    if(panel) panel.innerHTML = `
      <div class="cycle-big-day"><b>Day ${state.day}</b><span>本次經期進行中</span></div>
      <div class="cycle-meta"><span>開始日 ${fmt(state.active.start)}</span><span>尚未結束</span></div>`;
    if(startBtn){ startBtn.disabled = false; startBtn.textContent = '✏️ 修改開始日期'; }
    if(endBtn) endBtn.disabled = false;
    if(hint) hint.textContent = `目前是本次經期 Day ${state.day}，每天儲存只會更新狀況，不會重設 Day 1。`;
    if(dailyBtn) dailyBtn.disabled = false;
  }else{
    if(badge) badge.textContent = '尚未開始';
    if(panel) panel.innerHTML = state.nextStart
      ? `<div class="cycle-big-day"><b>${fmt(state.nextStart)}</b><span>下次預估開始日</span></div>`
      : `<div class="cycle-big-day"><b>待開始</b><span>按下開始按鈕建立新週期</span></div>`;
    if(startBtn){ startBtn.disabled = false; startBtn.textContent = '🩸 登記經期開始日'; }
    if(endBtn) endBtn.disabled = true;
    if(hint) hint.textContent = '目前沒有進行中的經期；請先登記本次經期開始日。';
    if(dailyBtn) dailyBtn.disabled = true;
  }
}


function openPillCycleModal(){
  const current = $('#pillCycleStartDate')?.value || '';
  const modal = document.createElement('div');
  modal.className = 'cycle-modal-backdrop';
  modal.id = 'pillCycleModal';
  modal.innerHTML = `
    <div class="cycle-modal" role="dialog" aria-modal="true" aria-labelledby="pillCycleModalTitle">
      <button type="button" class="cycle-modal-close" aria-label="關閉">×</button>
      <div class="cycle-modal-icon">💊</div>
      <h3 id="pillCycleModalTitle">設定本輪開始日期</h3>
      <p>這個日期會作為避孕藥 Day 1。</p>
      <label class="cycle-modal-field">
        <span>實際開始日期</span>
        <input id="pillCycleModalDate" type="date" value="${current}">
      </label>
      <div class="cycle-modal-actions">
        <button type="button" class="cycle-modal-secondary">取消</button>
        <button type="button" class="cycle-modal-primary">儲存</button>
      </div>
    </div>
  `;

  document.body.appendChild(modal);
  document.body.classList.add('modal-open');

  const close = () => {
    modal.remove();
    document.body.classList.remove('modal-open');
  };

  modal.querySelector('.cycle-modal-close')?.addEventListener('click', close);
  modal.querySelector('.cycle-modal-secondary')?.addEventListener('click', close);
  modal.addEventListener('click', event => {
    if(event.target === modal) close();
  });

  modal.querySelector('.cycle-modal-primary')?.addEventListener('click', async () => {
    const date = modal.querySelector('#pillCycleModalDate')?.value;
    if(!date){
      toast('請先選擇實際開始吃藥的日期');
      return;
    }

    const btn = modal.querySelector('.cycle-modal-primary');
    btn.disabled = true;
    btn.textContent = '儲存中…';

    try{
      await setPillCycleStart(date);
      close();
      toast(`已將 ${fmt(date)} 設為本輪避孕藥 Day 1`);
      await renderPeriod();
      await renderDashboard();
    }catch(error){
      console.error('pill cycle modal save failed', error);
      toast(error?.message || '無法儲存避孕藥週期');
      btn.disabled = false;
      btn.textContent = '儲存';
    }
  });
}

function pillStatusCopy(state){
  if(state.status === 'reminding'){
    return {title:`Day ${state.pillDay} / ${PILL_CYCLE_DAYS}`,status:state.pillDay===PILL_CYCLE_DAYS?'今天最後一天':`剩餘 ${PILL_CYCLE_DAYS-state.pillDay} 天`,note:'今晚 21:00 提醒',tone:'active'};
  }
  if(state.status === 'preparing'){
    return {title:'下一輪準備中',status:'明天開始新一輪',note:state.pillStart?`預計 ${fmt(state.pillStart)}`:'',tone:'preparing'};
  }
  if(state.status === 'waiting_next'){
    return {title:'下一輪準備中',status:`經期 Day ${state.periodDay}`,note:state.pillStart?`預計 ${fmt(state.pillStart)} 開始`:'',tone:'preparing'};
  }
  if(state.status === 'completed'){
    return {title:'本輪已完成',status:'等待下一輪經期',note:state.pillStart?`${fmt(state.pillStart)}－${fmt(addDaysISO(state.pillStart,PILL_CYCLE_DAYS-1))}`:'',tone:'completed'};
  }
  return {title:'尚未設定',status:'等待下一輪開始',note:state.pillStart?`預計 ${fmt(state.pillStart)}`:'',tone:'waiting'};
}
async function renderPeriod(){
  const info = await getPeriodPrediction();
  const state = await getCycleEngineState();
  const logs = await getPeriodDailyLogs();
  const mood = getDailyAngryPhoto();
  const warningText = getPeriodWarning();
  const alertActive = !!state.active && state.day <= 4;
  const pillState = await getPillEngineState();
  const pillCopy = pillStatusCopy(pillState);

  const periodCard = $('#periodCard');
  if(periodCard){
    periodCard.innerHTML = `
      ${alertActive
        ? `<div class="period-img-wrap"><img class="feature-img" src="${assetUrl(mood.src)}" alt="小舜警報照片"><div class="period-alert-chip">🚨 經期第 ${state.day} 天</div></div>`
        : renderCutePeriodImage()}
      <div class="feature-body cycle-feature-body">
        <div class="cycle-feature-head">
          <div>
            <span class="cycle-kicker">CYCLE STATUS</span>
            <h3>${state.active ? `🌸 本次經期 Day ${state.day}` : '🌸 漂亮小舜'}</h3>
          </div>
          <span class="cycle-status-pill ${state.active ? 'active' : ''}">
            ${state.active ? '進行中' : '未進行中'}
          </span>
        </div>

        <div class="cycle-stat-grid">
          <article class="cycle-stat-item">
            <span>🩷</span>
            <strong>${info.cycle}</strong>
            <small>平均週期</small>
          </article>
          <article class="cycle-stat-item">
            <span>🌸</span>
            <strong>${info.avgDays}</strong>
            <small>平均經期</small>
          </article>
          <article class="cycle-stat-item">
            <span>📅</span>
            <strong>${state.active ? `Day ${state.day}` : cycleDateLabel(info.nextStart)}</strong>
            <small>${state.active ? '本次狀態' : '預估開始'}</small>
          </article>
        </div>

        <p class="cycle-overview-note">
          ${state.active
            ? (alertActive ? warningText : '本次經期仍在進行中；確認最後一天後，可用「登記經期結束日」回溯補登。')
            : '目前沒有進行中的經期。開始後，每日紀錄都會歸在同一個週期。'}
        </p>

        <section class="pill-status-card ${pillCopy.tone}">
          <div class="pill-status-top">
            <div>
              <span class="cycle-kicker">PILL CYCLE</span>
              <h3>💊 避孕藥</h3>
            </div>
            <span class="pill-status-badge">${pillCopy.title}</span>
          </div>

          <div class="pill-status-main">
            <strong>${pillCopy.status}</strong>
            ${pillCopy.note ? `<span>${pillCopy.note}</span>` : ''}
          </div>

          <div class="pill-status-meta">
            <div>
              <small>${['preparing','waiting_next'].includes(pillState.status) ? '預計開始日' : '實際開始日'}</small>
              <strong>${pillState.pillStart ? fmt(pillState.pillStart) : '尚未設定'}</strong>
            </div>
            <button type="button" class="pill-edit-btn" id="openPillCycleModal">修改開始日期</button>
          </div>

          <input id="pillCycleStartDate" type="hidden" value="${pillState.pillStart || ''}">
          <p class="pill-status-footnote">提醒以實際服藥 Day 1 為基準，仍以醫師與藥袋指示為準。</p>
        </section>

        <button type="button" class="notification-enable-btn" onclick="requestPeriodNotifications()">開啟手機通知</button>
      </div>`;

    $('#openPillCycleModal')?.addEventListener('click', openPillCycleModal);
    bindImageFallbacks(periodCard);
  }

  await renderCycleControls(state);

  const groupedLogs = groupByMonth(logs,'date');
  const completed = info.records || [];
  const groupedRanges = groupByMonth(completed,'start');
  const allKeys = [...new Set([...groupedLogs.map(x=>x[0]), ...groupedRanges.map(x=>x[0])])].sort().reverse();

  $('#periodTable').innerHTML = `<div class="period-table glass">
    <div class="period-table-head"><b>經期歷史數據</b><span>平均週期 ${info.cycle} 天 / 平均 ${info.avgDays} 天</span></div>
    ${allKeys.length ? allKeys.map(key=>{
      const monthLogs=(groupedLogs.find(x=>x[0]===key)||[key,[]])[1];
      const monthRanges=(groupedRanges.find(x=>x[0]===key)||[key,[]])[1];
      return `<details class="month-accordion"><summary><b>${monthTitle(key,'經期狀況')}</b><span>${summarizePeriodMonth(monthRanges,monthLogs)}</span></summary>
        ${monthRanges.map(r=>`<div class="record-row"><div><b>${fmt(r.start)}～${fmt(r.end)}</b><p>${dayDiff(r.end,r.start)+1} 天${r.note?`・${r.note}`:''}</p></div></div>`).join('')}
        ${monthLogs.map(l=>`<div class="record-row daily-log-row"><div><b>${fmt(l.date)}</b><p>流量：${l.flow||'—'}｜疼痛：${l.pain||0}｜情緒：${l.mood||'—'}${l.symptoms?`<br>狀況：${l.symptoms}`:''}${l.note?`<br>備註：${l.note}`:''}</p></div><button onclick="deletePeriodDailyLog('${l.id}')">刪除</button></div>`).join('')}
      </details>`;
    }).join('') : '<div class="empty-card">尚無已完成的經期紀錄。</div>'}
  </div>`;

  const periodLogDate = $('#periodLogDate');
  if(periodLogDate && !periodLogDate.value) periodLogDate.value = todayISO();

  const startBtn = $('#periodCycleStartBtn');
  const endBtn = $('#periodCycleEndBtn');
  const dailyBtn = $('#periodDailyLogBtn');
  if(startBtn) startBtn.onclick = startCycleFromUI;
  if(endBtn) endBtn.onclick = endCycleFromUI;
  if(dailyBtn) dailyBtn.onclick = savePeriodDailyLog;
}

async function dashboardQuestionState(){
  const answers = await getDailyCoupleAnswers();
  const answered = new Set(answers.map(a=>a.author));
  return {
    shun: answered.has('蕭小舜'),
    wayne: answered.has('懷寶'),
    complete: answered.has('蕭小舜') && answered.has('懷寶')
  };
}

async function renderDashboard(){
  const grid = $('#dashboardGrid');
  if(!grid) return;

  const [cycleState, questionState, kapiRecords] = await Promise.all([
    getCycleEngineState(),
    dashboardQuestionState(),
    getKapiRecords()
  ]);

  const lastKapi = [...kapiRecords].sort((a,b)=>String(b.date).localeCompare(String(a.date)))[0] || null;
  const kapiRange = nextKapiRange(lastKapi);
  const today = todayISO();
  const pillState = await getPillEngineState();
  const pillStatus = {
    icon: pillState.status === 'preparing' ? '⏳' : '💊',
    title: pillState.title,
    detail: pillState.detail
  };

  const nextEvent = getNextSpecialEvent();
  const milestoneState = relationshipMilestoneState();

  const cards = [
    {
      icon:'❤️',
      title:'在一起',
      value:`${daysTogether()} 天`,
      detail:'蕭小舜 ♡ 懷寶',
      tab:'home'
    },
    {
      icon:'🌸',
      title:cycleState.active ? '本次經期' : '經期狀態',
      value:cycleState.active ? `Day ${cycleState.day}` : (cycleState.nextStart ? fmt(cycleState.nextStart) : '待開始'),
      detail:cycleState.active ? `開始於 ${fmt(cycleState.active.start)}・尚未結束` : '下一次預估／等待開始',
      tab:'period'
    },
    {
      icon:pillStatus.icon,
      title:pillStatus.title,
      value:pillState.status === 'reminding'
        ? `${pillState.pillDay}/${PILL_CYCLE_DAYS}`
        : (pillState.status === 'preparing' ? '明天' : (pillState.status === 'waiting_next' ? `Day ${pillState.periodDay}` : '—')),
      detail:pillStatus.detail,
      tab:'period'
    },
    {
      icon:'🎮',
      title:'今日必答',
      value:questionState.complete ? '兩人完成' : `${Number(questionState.shun)+Number(questionState.wayne)}/2`,
      detail:`小舜 ${questionState.shun?'✓':'○'}・懷寶 ${questionState.wayne?'✓':'○'}`,
      tab:'game'
    },
    {
      icon:'🦎',
      title:'卡皮',
      value:kapiRange ? `${fmt(kapiRange.start)}～${fmt(kapiRange.end)}` : '待紀錄',
      detail:kapiRange ? kapiStatusText(kapiRange) : '新增餵食紀錄後開始推算',
      tab:'kapi'
    },
    {
      icon:nextEvent?.emoji || '📅',
      title:'下一個重要日子',
      value:nextEvent ? nextEvent.name : '尚無日期',
      detail:nextEvent ? `${fmt(nextEvent.date)}・${specialEventCountdownText(nextEvent)}` : '等待設定',
      tab:'home'
    },
    {
      icon:'💞',
      title:'交往里程碑',
      value:milestoneState.isMilestone
        ? `今天第 ${milestoneState.currentDay} 天！`
        : `第 ${milestoneState.currentDay} 天`,
      detail:milestoneState.isMilestone
        ? `下一站：第 ${milestoneState.currentDay + 100} 天`
        : `第 ${milestoneState.nextMilestone} 天倒數 ${milestoneState.daysRemaining} 天`,
      tab:'home'
    },
    {
      icon:'📷',
      title:'回憶照片',
      value:`${photos.length} 張`,
      detail:'每天首頁隨機回顧一張',
      tab:'home'
    }
  ];

  $('#dashboardDate').textContent = today;
  grid.innerHTML = cards.map(card=>`
    <button class="dashboard-card" type="button" onclick="showTab('${card.tab}')">
      <span class="dashboard-icon">${card.icon}</span>
      <span class="dashboard-copy"><small>${card.title}</small><b>${card.value}</b><em>${card.detail}</em></span>
    </button>`).join('');
}

// Extend initialization without changing the rest of the app.
const originalInitV102 = init;
init = async function(){
  await originalInitV102();
  await renderDashboard().catch(error => console.warn('dashboard failed', error));
};

// Refresh dashboard after tab visits and writes.
const originalShowTabV102 = showTab;
showTab = function(id){
  originalShowTabV102(id);
  if(id === 'home') renderDashboard().catch(()=>{});
};

window.startCycleFromUI = startCycleFromUI;
window.endCycleFromUI = endCycleFromUI;
window.renderDashboard = renderDashboard;
window.getPillEngineState = getPillEngineState;
