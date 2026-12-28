import {defineConfig} from '@playwright/test'
export default defineConfig({
  testDir:'./tests',workers:1,timeout:60000,expect:{timeout:15000},
  use:{baseURL:'http://localhost:5173',channel:'chrome'},
  webServer:[
    {command:process.platform==='win32'?'.venv\\Scripts\\python.exe -m backend.scripts.admin_dev':'.venv/bin/python -m backend.scripts.admin_dev',cwd:'..',url:'http://127.0.0.1:8000/health',reuseExistingServer:true},
    {command:'npm run dev',url:'http://localhost:5173',reuseExistingServer:true}
  ]
})
