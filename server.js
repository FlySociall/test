const express = require("express");
const request = require("request");
const app = express();

// Cache em memória simples
const cache = {};
const CACHE_DURATION = 60 * 60 * 1000; // 1 hora de cache para recursos estáticos

// Script JavaScript para interceptar links, formulários e requisições AJAX
const INTERCEPT_SCRIPT = `
<script>
(function() {
    // Flag para garantir que o script só seja executado uma vez por documento
    if (window.proxifyScriptLoaded) return;
    window.proxifyScriptLoaded = true;

    const PROXY_PREFIX = window.location.origin + '/bypass?url=';

    // Função auxiliar para reescrever o URL para o proxy
    function rewriteUrl(originalUrl) {
        if (!originalUrl || originalUrl.startsWith(PROXY_PREFIX)) {
            return originalUrl;
        }
        // Converte para URL absoluto antes de reescrever
        const absoluteUrl = new URL(originalUrl, document.baseURI).href;
        return PROXY_PREFIX + encodeURIComponent(absoluteUrl);
    }

    // 1. Interceptação de Links (<a>)
    document.addEventListener('click', function(e) {
        let target = e.target;
        while (target && target.tagName !== 'A') {
            target = target.parentNode;
        }

        if (target && target.tagName === 'A' && target.href) {
            // Previne a navegação padrão
            e.preventDefault();
            
            // Navega o iframe para o novo URL do proxy
            window.location.href = rewriteUrl(target.href);
        }
    }, true); // Usa captura para garantir que o evento seja interceptado antes de outros manipuladores

    // 2. Interceptação de Formulários (<form>)
    document.addEventListener('submit', function(e) {
        let target = e.target;
        if (target && target.tagName === 'FORM' && target.action) {
            // Previne a submissão padrão
            e.preventDefault();
            
            // Reescreve a ação do formulário para o proxy
            const originalAction = target.action;
            target.action = rewriteUrl(originalAction);
            
            // Submete o formulário com a ação reescrita
            target.submit();
        }
    }, true);

    // 3. Interceptação de Requisições AJAX (XMLHttpRequest)
    const originalXhrOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function(method, url, async, user, password) {
        const proxiedUrl = rewriteUrl(url);
        return originalXhrOpen.apply(this, [method, proxiedUrl, async, user, password]);
    };

    // 4. Interceptação de Requisições Fetch
    if (window.fetch) {
        const originalFetch = window.fetch;
        window.fetch = function(resource, options) {
            if (typeof resource === 'string') {
                resource = rewriteUrl(resource);
            } else if (resource instanceof Request) {
                // Se for um objeto Request, cria um novo com o URL reescrito
                resource = new Request(rewriteUrl(resource.url), resource);
            }
            return originalFetch.apply(this, [resource, options]);
        };
    }
})();
</script>
`;

function injectContent(html, baseUrl) {
    const baseTag = `<base href="${baseUrl}">`;
    const contentToInject = baseTag + INTERCEPT_SCRIPT;
    
    // Tenta injetar a tag <base> e o script dentro da tag <head>
    if (html.includes("<head>")) {
        return html.replace("<head>", `<head>${contentToInject}`);
    }
    // Se não encontrar <head>, tenta injetar no início do <html>
    if (html.includes("<html>")) {
        return html.replace("<html>", `<html><head>${contentToInject}</head>`);
    }
    // Se não encontrar <html>, retorna o HTML original (pode não ser HTML válido)
    return html;
}

app.get("/bypass", (req, res) => {
    const target = req.query.url;
    if (!target) return res.send("Missing url");

    // 1. Tenta servir do cache
    if (cache[target] && cache[target].expiry > Date.now()) {
        const cached = cache[target];
        // Copia os cabeçalhos do cache
        Object.keys(cached.headers).forEach(key => {
            res.set(key, cached.headers[key]);
        });
        // Define o Content-Length do corpo em cache
        res.set('Content-Length', Buffer.byteLength(cached.body, 'utf8'));
        
        // Se for HTML, o corpo já está modificado no cache
        if (cached.isHtml) {
            res.send(cached.body);
        } else {
            // Para outros recursos, envia o buffer original
            res.send(cached.body);
        }
        return;
    }

    // Usa a biblioteca URL para garantir que o target é um URL válido e para obter a base
    let targetUrl;
    try {
        targetUrl = new URL(target);
    } catch (e) {
        return res.status(400).send("Invalid URL provided");
    }
    
    // O URL base para recursos relativos deve ser o URL do alvo
    const baseUrl = targetUrl.origin + targetUrl.pathname.substring(0, targetUrl.pathname.lastIndexOf('/') + 1);

    request({
        url: target,
        headers: { "User-Agent": "Mozilla/5.0" },
        encoding: null // Importante para lidar com dados binários/comprimidos
    }, (error, response, body) => {
        if (error) {
            console.error(error);
            return res.status(500).send("Error fetching target URL");
        }

        // Remove cabeçalhos que impedem o iframing
        delete response.headers["x-frame-options"];
        delete response.headers["content-security-policy"];
        delete response.headers["frame-ancestors"];

        const contentType = response.headers['content-type'] || '';
        const isHtml = contentType.includes('text/html');
        let finalBody = body;

        // Se for HTML, precisamos modificar o corpo para injetar a tag <base> e o script
        if (isHtml) {
            // Tenta decodificar o corpo como string (assumindo UTF-8, mas pode ser outro)
            let htmlBody = body.toString('utf8');
            
            // Injeta a tag <base> e o script
            finalBody = injectContent(htmlBody, baseUrl);
            
            // Atualiza o Content-Length para o corpo modificado
            response.headers['content-length'] = Buffer.byteLength(finalBody, 'utf8');
        }

        // 2. Armazena no cache (apenas para GET requests e status 200)
        if (response.statusCode === 200 && req.method === 'GET') {
            // Copia os cabeçalhos, removendo Content-Encoding se presente
            const headersToCache = {};
            Object.keys(response.headers).forEach(key => {
                if (key.toLowerCase() !== 'content-encoding') {
                    headersToCache[key] = response.headers[key];
                }
            });

            cache[target] = {
                body: finalBody,
                headers: headersToCache,
                expiry: Date.now() + CACHE_DURATION,
                isHtml: isHtml
            };
        }

        // 3. Envia a resposta
        // Copia todos os outros cabeçalhos, exceto Content-Encoding (pois decodificamos)
        Object.keys(response.headers).forEach(key => {
            if (key.toLowerCase() !== 'content-encoding') {
                res.set(key, response.headers[key]);
            }
        });

        res.send(finalBody);
    });
});

app.listen(3000, () => console.log("Bypass ativo em http://localhost:3000/bypass"));
