(() => {
  const library = document.getElementById('cost-library');
  const find = id => document.getElementById(id);
  const search = find('cost-search');
  const trade = find('cost-trade');
  const status = find('cost-status');
  const form = find('cost-form');
  const addRate = find('cost-new-rate');
  const results = find('cost-results');
  const quoteRows = find('cost-lines');
  const money = new Intl.NumberFormat('en-GB', {style:'currency', currency:'GBP'});
  const format = pence => money.format(pence / 100);
  let starterRequest;
  let rates = [];
  let requestNumber = 0;
  let editingRate = null;

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function button(text, label, handler) {
    const node = element('button', text, 'risk-btn');
    node.type = 'button';
    node.setAttribute('aria-label', label);
    node.addEventListener('click', handler);
    return node;
  }

  async function accountRequest(path='', options={}) {
    const response = await fetch(API+'/api/cost-library'+path, {
      ...options,
      headers: {Authorization:'Bearer '+token, 'Content-Type':'application/json'}
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not save or load your rates.');
    return data;
  }

  function loadStarters() {
    starterRequest ??= fetch('/cost-library-starters.json').then(response => {
      if (!response.ok) throw new Error('Could not load starter rates.');
      return response.json();
    }).catch(error => { starterRequest = undefined; throw error; });
    return starterRequest;
  }

  async function loadRates() {
    const request = ++requestNumber;
    const owner = currentUser?.id;
    const sessionToken = token;
    const personal = currentUser && !currentUser.guest;
    const previousTrade = trade.value;
    rates = [];
    renderResults();
    status.textContent = 'Loading rates…';
    addRate.hidden = !personal;
    find('cost-guest-hint').hidden = !!personal;
    try {
      const [starters, saved] = await Promise.allSettled([loadStarters(), personal ? accountRequest() : []]);
      if (request !== requestNumber || currentUser?.id !== owner || token !== sessionToken) return;
      rates = [
        ...(starters.status === 'fulfilled' ? starters.value : []),
        ...(saved.status === 'fulfilled' ? saved.value.map(rate => ({...rate, personal:true})) : [])
      ];
      status.textContent = [starters.status === 'rejected' ? 'Starter rates could not load.' : '',
        saved.status === 'rejected' ? 'Your rates could not load. Reopen the library to retry.' : ''].filter(Boolean).join(' ');
      refreshTrades(previousTrade);
      renderResults();
    } catch {
      if (request === requestNumber) status.textContent = 'Rates could not load. Reopen the library to retry.';
    }
  }

  function refreshTrades(selected=trade.value) {
    const categories = [...new Set(rates.map(rate => rate.trade))].sort((a,b) => a.localeCompare(b));
    trade.replaceChildren(new Option('All trades',''), ...categories.map(name => new Option(name,name)));
    if (categories.includes(selected)) trade.value = selected;
  }

  function renderResults() {
    const query = search.value.trim().toLowerCase();
    const visible = rates.filter(rate => (!trade.value || rate.trade === trade.value) &&
      (rate.name+' '+rate.trade).toLowerCase().includes(query));
    results.replaceChildren();
    if (!visible.length && rates.length) results.append(element('p','No matching rates.','field-hint'));
    for (const rate of visible) {
      const row = element('div','', 'pq-cost-row');
      const item = element('div','', 'pq-cost-item');
      item.append(element('strong',rate.name),element('div',
        rate.trade+' · '+format(rate.unitPence)+' / '+rate.unit,'field-hint'));
      if (rate.source) {
        const link = element('a','Wickes · checked '+rate.checked,'field-hint');
        link.href = rate.source;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        item.append(link);
      }
      const actions = element('div','','pq-cost-actions');
      if (rate.personal) actions.append(button('Edit','Edit rate for '+rate.name,()=>showForm(rate)));
      actions.append(button('Add','Add '+rate.name,()=>addToQuote(rate)));
      row.append(item,actions);
      results.append(row);
    }
  }

  function addToQuote(rate) {
    if (costLibraryLines.length >= 25) {
      status.textContent = 'Use up to 25 library items on one quote.';
      return;
    }
    const {name, unit, unitPence} = rate;
    setCostLibraryLines([...costLibraryLines,{name, unit, unitPence, quantity:1}],true);
    status.textContent = name+' added to this quote.';
    quoteRows.lastElementChild.querySelector('input').focus();
  }

  function showForm(rate=null) {
    editingRate = rate;
    form.reset();
    form.elements.namedItem('name').value = rate?.name || '';
    form.elements.trade.value = rate?.trade || trade.value;
    if (rate) {
      form.elements.unit.value = rate.unit;
      form.elements.price.value = (rate.unitPence / 100).toFixed(2);
    }
    form.hidden = false;
    addRate.setAttribute('aria-expanded','true');
    form.elements.namedItem('name').focus();
  }

  function closeForm() {
    form.hidden = true;
    editingRate = null;
    addRate.setAttribute('aria-expanded','false');
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const name = form.elements.namedItem('name').value.trim();
    const category = form.elements.trade.value.trim();
    if (!name || !category) { status.textContent = 'Enter an item name and trade.'; return; }
    const owner = currentUser?.id;
    const sessionToken = token;
    const submit = form.querySelector('[type="submit"]');
    if (submit.disabled) return;
    const id = editingRate?.id;
    const body = JSON.stringify({name, trade:category, unit:form.elements.unit.value,
      unitPence:Math.round(form.elements.price.valueAsNumber*100)});
    submit.disabled = true;
    try {
      const saved = await accountRequest(id ? '/'+id : '', {method:id?'PATCH':'POST', body});
      if (currentUser?.id !== owner || token !== sessionToken) return;
      rates = [...rates.filter(rate=>!(rate.personal && rate.id===saved.id)), {...saved, personal:true}];
      search.value = saved.name;
      refreshTrades(saved.trade);
      renderResults();
      closeForm();
      status.textContent = 'Saved '+saved.name+' to your private rates.';
      results.querySelector('.pq-cost-actions button:last-child')?.focus();
    } catch (error) { status.textContent = error.message; }
    finally { submit.disabled = false; }
  });

  function numeric(label, value, min, max, onChange) {
    const field = element('label',label,'field-label');
    const input = element('input','','field-input');
    Object.assign(input, {type:'number',inputMode:'decimal',step:'0.01',min,max,value,required:true});
    function update() {
      if (!input.validity.valid) return;
      value=input.valueAsNumber;
      onChange(value);
    }
    input.addEventListener('input',update);
    input.addEventListener('blur',()=>{ if (!input.validity.valid) input.value = String(value); });
    field.append(input);
    return field;
  }

  function renderSubtotal() {
    const count = costLibraryLines.length;
    const subtotal = format(costLibraryPence());
    find('q-manual-materials-label').textContent = count ? 'Additional materials outside the Cost Library (£)' : 'Materials you are supplying (£)';
    find('cost-library-summary').textContent = count ? count+' · '+subtotal : '';
    find('cost-subtotal').textContent = subtotal;
    find('cost-lines-section').hidden = !count;
  }

  function renderQuoteRows() {
    quoteRows.replaceChildren();
    for (const [index,line] of costLibraryLines.entries()) {
      const row = element('div','','pq-cost-line');
      const heading = element('div','','pq-cost-line-heading');
      const remove = button('Remove','Remove '+line.name,()=>{
        setCostLibraryLines(costLibraryLines.filter((_,i)=>i!==index),true);
        library.querySelector('summary').focus();
      });
      heading.append(element('strong',line.name),remove);
      const fields = element('div','','pq-cost-fields');
      const lineTotal = element('output','');
      const update = () => {
        lineTotal.textContent = format(Math.round(line.unitPence*line.quantity));
        renderSubtotal();
        updateProfitNudges();
        saveBuilderDraft();
      };
      fields.append(numeric('Quantity ('+line.unit+')',line.quantity,0.01,10000,value=>{
        line.quantity=value; update();
      }),numeric('Unit cost (£)',line.unitPence/100,0,100000,value=>{
        line.unitPence=Math.round(value*100); update();
      }));
      lineTotal.textContent = format(Math.round(line.unitPence*line.quantity));
      row.append(heading,fields,lineTotal);
      quoteRows.append(row);
    }
    renderSubtotal();
  }

  library.addEventListener('toggle', () => {
    if (library.open) void loadRates();
    else { ++requestNumber; closeForm(); }
  });
  search.addEventListener('input',renderResults);
  trade.addEventListener('change',renderResults);
  addRate.addEventListener('click',()=>showForm());
  find('cost-cancel').addEventListener('click',()=>{ closeForm(); addRate.focus(); });
  window.addEventListener('pq:cost-lines',renderQuoteRows);
  window.addEventListener('pq:cost-account-cleared',()=>{
    ++requestNumber;
    rates=[];
    results.replaceChildren();
    form.reset();
    closeForm();
    search.value='';
    refreshTrades('');
    status.textContent='';
    library.open=false;
  });
  renderQuoteRows();
})();
