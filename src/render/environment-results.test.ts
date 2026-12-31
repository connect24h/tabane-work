import {expect,it} from 'vitest';
import {renderEnvironments} from './environment-results.ts';
const project={id:'demo',done:2,failed:1,rejected:0,waiting:{merge:1,proposals:0,attention:0},recent:[{title:'PRIVATE'}]};
const snapshot={env:'west',results:{generatedAt:'2026-01-02T00:00:00Z',days:7,projects:[project]}};
it('renders read-only environment filters and ignores descriptions and action controls',()=>{
 const html=renderEnvironments({local:'east',snapshots:[snapshot,{...snapshot,env:'east'}]},'ja');
 expect(html).toContain('west');
 expect(html).toContain('east');
 expect(html).toContain('demo');
 expect(html).not.toMatch(/PRIVATE|<form|<script/);
 expect(()=>renderEnvironments({local:'east',snapshots:[{...snapshot,env:'<script>'}]},'en')).toThrow();
});
