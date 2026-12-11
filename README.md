# hs-hardcore-software-prospector

Prospecção B2B da HS Hardcore Software. A interface estática é publicada no GitHub Pages; as consultas Gemini e Google Search são feitas pelo backend, sem expor a chave no navegador.

## Desenvolvimento local

1. Copie `.env.example` para `.env` e preencha `GEMINI_API_KEY` localmente. Não faça commit desse arquivo.
2. Execute `npm start` com Node.js 20.12 ou superior.
3. Abra `http://localhost:3000`; o servidor disponibiliza a interface e a API na mesma origem.

Execute os testes com `npm test`.

## Publicação do backend

O arquivo `render.yaml` descreve o serviço para o Render. Crie um Blueprint a partir deste repositório e defina `GEMINI_API_KEY` como variável secreta no painel do Render. Não coloque a chave em `index.html`, `api-config.js` ou no GitHub.

Depois que o serviço iniciar, ele também servirá a interface em sua própria URL. Para continuar usando o GitHub Pages, copie a URL pública do serviço para `api-config.js`, por exemplo `window.HS_API_BASE_URL = 'https://seu-servico.onrender.com';`, e publique essa alteração. O endpoint `/health` confirma se o serviço está ativo e se a chave foi configurada, sem revelar seu valor.

O Render Free pode suspender serviços sem tráfego; a primeira busca após uma pausa pode demorar. A busca também depende da disponibilidade e dos limites de uso do Gemini API com Google Search grounding.
