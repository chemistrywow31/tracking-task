function inline(parent,text) {
  for (const part of text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g)) {
    if (/^\*\*[^*]+\*\*$/.test(part) || /^`[^`]+`$/.test(part)) {
      const bold=part.startsWith('**'), node=document.createElement(bold?'strong':'code');
      node.textContent=part.slice(bold?2:1,bold?-2:-1); parent.append(node);
    } else parent.append(document.createTextNode(part));
  }
}
export function render(parent,body) {
  parent.replaceChildren();
  const lines=body.split('\n'); let list=null;
  for(let i=0;i<lines.length;i++) {
    const line=lines[i], heading=/^(#{1,3}) (.+)/.exec(line);
    if (!/^[-*] /.test(line)) list=null;
    if(line==='```' && lines.indexOf('```',i+1)>i){
      const end=lines.indexOf('```',i+1),pre=document.createElement('pre');
      pre.textContent=lines.slice(i+1,end).join('\n'); parent.append(pre); i=end;
    } else if (/^[-*] /.test(line)) {
      if(!list){list=document.createElement('ul');parent.append(list)}
      const li=document.createElement('li');inline(li,line.slice(2));list.append(li);
    } else if(line) {
      const node=document.createElement(heading?'h'+heading[1].length:'p');
      inline(node,heading?heading[2]:line);parent.append(node);
    }
  }
}
