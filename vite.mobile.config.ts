import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';

// Gradle consumes this directory as generated assets (not dist-ui).
export default defineConfig({
  base:'./', publicDir:false,
  plugins:[react(), {name:'android-entry', enforce:'post', generateBundle(_, bundle){
    const page=bundle['mobile-web.html'];
    if (!page || page.type !== 'asset') throw new Error('Missing Android entry page');
    this.emitFile({type:'asset',fileName:'index.html',source:page.source});
    delete bundle['mobile-web.html'];
  }}],
  build:{target:'chrome100',outDir:'mobile-android/build/webbundle',emptyOutDir:true,
    rollupOptions:{input:'mobile-web.html'}}
});