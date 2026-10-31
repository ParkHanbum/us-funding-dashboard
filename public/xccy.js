(() => {
  const el = id => document.getElementById(id);
  const escape = s => String(s ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const bp = n => n == null ? '—' : `${n > 0 ? '+' : ''}${Number(n).toFixed(2)} bp`;
  const states = {
    NOT_CONFIGURED:'CME 연결 대기', MIGRATION_REQUIRED:'데이터 저장소 준비 중',
    WAITING_FIRST_RUN:'첫 수집 대기', AUTH_REQUIRED:'CME 인증 확인 필요',
    ENTITLEMENT_REQUIRED:'CME 접근 권한 확인 필요', RATE_LIMITED:'CME 요청 제한 · 재시도 대기',
    NETWORK_ERROR:'CME 연결 지연', SOURCE_UNAVAILABLE:'CME 응답 지연', STORAGE_ERROR:'저장 확인 필요',
    SOURCE_REGRESSION:'CME 공표일 재확인 필요',PUBLIC_SOURCE_BLOCKED:'CME 공개 데이터 연결 지연'
  };
  let report = null, range = 63;
  function renderReading(data) {
    const last=data.latest, change=data.change_5d || {}, percentile=data.pressure_percentile || {};
    const cached=data.status?.state!=='READY' || data.status?.stale;
    el('basisReadingLabel').textContent=last?.date ? `${last.date} ${cached?'마지막 저장값':'공표값'} 읽기` : '공표값을 읽는 법';
    if (typeof last?.basis_bp!=='number' || !Number.isFinite(last.basis_bp)) {
      el('basisReadingText').textContent='수준이 확인되지 않아 현재 가격과 최근 방향의 해석을 보류합니다. 아래 원리와 예시는 데이터 유무와 관계없이 읽을 수 있습니다.';
      return;
    }
    const b=last.basis_bp;
    const parts=[`${bp(b)}: ${b<0?'해당 만기의 달러 조달에 상대적 프리미엄이 붙는 쪽입니다.':b>0?
      '해당 만기에서는 상대적 달러 조달 프리미엄이 역전된 쪽입니다.':'금리 차이를 감안한 거래 가격의 괴리가 0bp에 가깝습니다.'}`];
    const delta=change.basis_bp;
    if (typeof delta==='number' && Number.isFinite(delta)) {
      parts.push(delta===0?'5개 이전 공표일과 같은 수준입니다.':
        `5개 이전 공표일보다 ${Math.abs(delta).toFixed(2)}bp ${delta<0?'내려 달러 조달 여건이 타이트해진 방향입니다.':'올라 달러 조달 여건이 느슨해진 방향입니다.'}`);
    } else {
      parts.push(change.reason==='CONTRACT_ROLL'?'만기 전환이 포함돼 5일 방향 비교는 보류합니다.':
        '5일 방향 비교는 공표값과 만기 정보가 확인될 때까지 보류합니다.');
    }
    if (typeof percentile.value==='number' && Number.isFinite(percentile.value))
      parts.push(`압력 백분위는 ${percentile.value.toFixed(1)}/100이며, 직전 ${percentile.count}개 표본 대비 상대적 위치입니다.`);
    el('basisReadingText').textContent=parts.join(' ');
  }
  function renderChart() {
    const rows = (report?.history || []).slice(-range);
    const values = rows.filter(r=>r.basis_bp != null);
    if (!values.length) {
      el('basisChart').innerHTML = '<p class="muted">수집된 공식 공표값이 없습니다.</p>';
      return;
    }
    const w=Math.max(300,el('basisChart').clientWidth),h=220,left=46,right=14,top=22,bottom=35;
    const low=Math.min(0,...values.map(r=>r.basis_bp)), high=Math.max(0,...values.map(r=>r.basis_bp));
    const pad=Math.max((high-low)*0.15,0.5), min=low-pad, max=high+pad;
    const first=Date.parse(rows[0].date), last=Date.parse(rows.at(-1).date);
    const x=d=>left+(Date.parse(d)-first)/Math.max(last-first,86400000)*(w-left-right);
    const y=v=>top+(max-v)/(max-min)*(h-top-bottom);
    const ticks=[min,0,max];
    let path='',previous=null;
    for (const r of rows) {
      if (r.basis_bp == null) { previous=null; continue; }
      const roll=previous && (!previous.imm_start || !r.imm_start || previous.imm_start!==r.imm_start || previous.imm_end!==r.imm_end);
      path+=`${!previous || roll ? 'M' : 'L'}${x(r.date).toFixed(2)},${y(r.basis_bp).toFixed(2)} `;
      previous=r;
    }
    const labels=[rows[0],rows[Math.floor((rows.length-1)/2)],rows.at(-1)];
    const uniqueLabels=[...new Map(labels.map(r=>[r.date,r])).values()];
    el('basisChart').innerHTML=`<svg viewBox="0 0 ${w} ${h}" role="img" aria-labelledby="basisChartTitle basisChartDescription">
      <title id="basisChartTitle">EUR/USD 베이시스 추이, 단위 bp</title>
      <desc id="basisChartDescription">${escape(rows[0].date)}부터 ${escape(rows.at(-1).date)}까지. 아래로 내려갈수록 달러 조달 압력이 큽니다. 만기가 바뀌거나 값이 없으면 선을 끊습니다.</desc>
      ${ticks.map(v=>`<line class="basis-grid" x1="${left}" x2="${w-right}" y1="${y(v)}" y2="${y(v)}"/><text x="${left-12}" y="${y(v)+4}" text-anchor="end">${v.toFixed(1)}</text>`).join('')}
      <line class="basis-zero" x1="${left}" x2="${w-right}" y1="${y(0)}" y2="${y(0)}"/>
      ${rows.filter(r=>r.roll).map(r=>`<line class="basis-roll" x1="${x(r.date)}" x2="${x(r.date)}" y1="${top}" y2="${h-bottom}"><title>${escape(r.date)} · 만기 전환</title></line>`).join('')}
      <path class="basis-line" d="${path}"/>
      ${values.map(r=>`<circle class="basis-point" tabindex="0" cx="${x(r.date)}" cy="${y(r.basis_bp)}" r="3"><title>${escape(r.date)} · ${bp(r.basis_bp)} · ${r.imm_start?`IMM ${escape(r.imm_start)} → ${escape(r.imm_end)}${r.maturity_source==='methodology'?' (방법론 산출)':''}`:'만기 전환 구간 · 날짜 미확인'}${r.crosses_year_end?' · 연말 포함':''}</title></circle>`).join('')}
      ${uniqueLabels.map((r,i)=>`<text x="${x(r.date)}" y="${h-9}" text-anchor="${i===0?'start':i===uniqueLabels.length-1?'end':'middle'}">${escape(r.date)}</text>`).join('')}
    </svg><p class="basis-chart-caption">점에서 공표일·값·만기를 확인하세요. 가로 점선: 0bp · 세로 점선: 만기 전환 · 끊김: 누락 또는 만기 미확인.</p>`;
  }
  function render(data) {
    report=data;
    const s=data.status || {}, last=data.latest, change=data.change_5d || {}, p=data.pressure_percentile || {};
    el('basisState').textContent=s.state==='READY' ? (s.stale?'갱신 확인 필요':'공식 공표값') : states[s.state] || 'CME 수집 확인 필요';
    el('basisState').classList.toggle('basis-ready',s.state==='READY' && !s.stale);
    el('basisLevel').textContent=bp(last?.basis_bp);
    el('basisDate').textContent=`공표일 ${last?.date || '—'}`;
    el('basisChange').textContent=bp(change.basis_bp);
    el('basisChangeNote').textContent=change.reason==='CONTRACT_ROLL' ? '만기 전환 포함 · 비교 보류' :
      change.reason==='MISSING_VALUE' ? '비교 구간 누락 · 계산 보류' :
      change.reason==='MATURITY_UNVERIFIED' ? '만기 확인 대기 · 비교 보류' : change.reason ? '비교 표본 부족' :
      `${change.from_date} 대비 · ${change.pressure_direction==='UP'?'압력 증가':change.pressure_direction==='DOWN'?'압력 감소':'변화 없음'}`;
    el('basisPercentile').textContent=p.value == null ? '—' : `${Number(p.value).toFixed(1)}%`;
    el('basisSample').textContent=`직전 ${p.count || 0}/${p.target_count || 252}개 · ${p.value == null ?
      (last && last.basis_bp==null?'최신 공표값 누락':`최소 ${p.minimum_count || 20}개 필요`) : '높을수록 압력 증가'}`;
    el('basisSample').title=p.from_date ? `${p.from_date} → ${p.to_date} · 현재 공표일 제외 · 계절 미조정` : '';
    el('basisWindow').textContent=p.from_date ? `${p.from_date} → ${p.to_date}` : '';
    el('basisMeter').style.width=p.value == null ? '0%' : `${Math.min(100,Math.max(0,p.value))}%`;
    el('basisMaturity').textContent=last?.imm_start ? `${last.imm_start} → ${last.imm_end}` : 'IMM 선도 3개월';
    el('basisTenor').textContent=last?.imm_start ? `${last.maturity_source==='methodology'?'방법론 산출 · ':''}${last.tenor_days}일 구간 · 공표일에서 시작까지 ${last.days_to_start}일${last.crosses_year_end?' · 연말 포함':''}` : last ? '만기 전환 구간 · 날짜 미확인' : '현물 시작 3개월과 구분';
    const notices=[];
    if (s.state!=='READY') notices.push(last ? '마지막으로 저장된 공표값입니다. CME 연결이 복구되면 자동 갱신합니다.' : 'CME 데이터를 아직 받지 못했습니다. 공식 값이 수집되면 자동으로 표시됩니다.');
    if (s.stale) notices.push('최근 수집 확인이 지연됐습니다. 공표일과 수집 확인 시각을 함께 확인하세요.');
    if (last?.basis_bp == null && last) notices.push('최신 공표값이 누락돼 수준과 파생 수치를 보류했습니다.');
    if (last?.crosses_year_end) notices.push('현재 만기는 연말을 포함합니다. 연말이 없는 기간과의 비교에는 계절 효과가 섞입니다.');
    if (change.reason==='MATURITY_UNVERIFIED') notices.push('비교 구간의 만기 날짜를 확인할 수 없어 5일 변화를 보류했습니다.');
    if (change.reason==='CONTRACT_ROLL') notices.push(`만기가 전환됐습니다${data.last_roll?` (${data.last_roll})`:''}. 5일 변화는 표시하지 않습니다.`);
    el('basisNotice').textContent=notices.join(' ');
    el('basisNotice').hidden=!notices.length;
    el('basisChecked').textContent=s.last_success_at ? `${s.source_kind==='api'?'CME API':'CME 공개 CSV'} · 수집 확인 ${new Date(s.last_success_at).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',hour12:false})} KST` : '수집 확인 —';
    renderReading(data);
    renderChart();
  }
  async function load() {
    try {
      const response=await fetch('/api/xccy/eurusd',{cache:'no-store',signal:AbortSignal.timeout(20000)});
      if (!response.ok) throw new Error('source unavailable');
      render(await response.json());
    } catch {
      el('basisState').textContent='수집 상태 확인 불가';
      el('basisState').classList.remove('basis-ready');
      if (report?.latest?.date) el('basisReadingLabel').textContent=`${report.latest.date} 마지막 저장값 읽기`;
      el('basisNotice').hidden=false;
      el('basisNotice').textContent=report ? '마지막으로 불러온 화면입니다. 공표일을 확인하세요. 다음 새로고침에서 다시 확인합니다.' : 'CME 데이터 확인이 지연됐습니다. 다음 새로고침에서 다시 확인합니다.';
    }
  }
  document.querySelectorAll('[data-basis-range]').forEach(button=>button.addEventListener('click',()=>{
    range=Number(button.dataset.basisRange);
    document.querySelectorAll('[data-basis-range]').forEach(b=>b.setAttribute('aria-pressed',String(b===button)));
    renderChart();
  }));
  new ResizeObserver(()=>{if(report) renderChart();}).observe(el('basisChart'));
  load(); setInterval(load,300000);
})();
