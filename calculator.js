/**
 * Safe, deterministic arithmetic expression parser & evaluator (no eval/Function).
 * Supports: +, -, *, /, ^, parentheses, unary +/-, commas in numbers,
 * unicode operators (×, ÷, −), percentages (e.g., 1000 + 15%, 15% of 2000),
 * multi-line sums, and chaining onto a previous calculation result.
 */

function normalizeExpression(raw) {
    let expr = String(raw || '').trim();

    // Normalize unicode operators and dashes
    expr = expr
        .replace(/[×✕✖]/g, '*')
        .replace(/[÷]/g, '/')
        .replace(/[−–—]/g, '-')
        .replace(/(\d),(?=\d)/g, '$1'); // Remove thousands commas inside numbers

    // Allow "x" between numbers/parentheses as multiplication (e.g., "100 x 3.82")
    expr = expr.replace(/(\d|\))\s*[xX]\s*(\d|\()/g, '$1 * $2');

    // Support "15% of 2000" -> "(15 / 100) * 2000"
    expr = expr.replace(/(\d+(?:\.\d+)?)\s*%\s*of\s*/gi, '($1 / 100) * ');

    // Support additive percentage like "1000 + 15%" -> "1000 * (1 + 15/100)"
    expr = expr.replace(/(\d+(?:\.\d+)?|\))\s*([\+\-])\s*(\d+(?:\.\d+)?)\s*%(?!\s*[\*\/])/g, (_, lhs, op, pct) => {
        return `(${lhs} ${op} (${lhs} * ${pct} / 100))`;
    });

    // Support remaining standalone percentage like "200 * 15%" -> "200 * (15/100)"
    expr = expr.replace(/(\d+(?:\.\d+)?)\s*%/g, '($1 / 100)');

    return expr.trim();
}

function tokenize(expr) {
    const tokens = [];
    let i = 0;

    while (i < expr.length) {
        const ch = expr[i];

        if (/\s/.test(ch)) {
            i++;
            continue;
        }

        if (/[0-9.]/.test(ch)) {
            let numStr = '';
            let dotCount = 0;
            while (i < expr.length && /[0-9.]/.test(expr[i])) {
                if (expr[i] === '.') dotCount++;
                if (dotCount > 1) {
                    throw new Error(`Invalid number near "${numStr}."`);
                }
                numStr += expr[i++];
            }
            const value = Number(numStr);
            if (!Number.isFinite(value)) {
                throw new Error(`Invalid number "${numStr}"`);
            }
            tokens.push({ type: 'NUMBER', value });
            continue;
        }

        if ('+-*/^()'.includes(ch)) {
            tokens.push({ type: 'OP', value: ch });
            i++;
            continue;
        }

        throw new Error(`Unexpected character "${ch}"`);
    }

    return tokens;
}

function parseTokens(tokens) {
    let pos = 0;

    function peek() {
        return tokens[pos];
    }

    function consume() {
        return tokens[pos++];
    }

    function parseExpression() {
        let left = parseTerm();
        while (peek() && peek().type === 'OP' && (peek().value === '+' || peek().value === '-')) {
            const op = consume().value;
            const right = parseTerm();
            left = op === '+' ? left + right : left - right;
        }
        return left;
    }

    function parseTerm() {
        let left = parsePower();
        while (peek() && peek().type === 'OP' && (peek().value === '*' || peek().value === '/')) {
            const op = consume().value;
            const right = parsePower();
            if (op === '/') {
                if (right === 0) throw new Error('Division by zero');
                left = left / right;
            } else {
                left = left * right;
            }
        }
        return left;
    }

    function parsePower() {
        let base = parseUnary();
        if (peek() && peek().type === 'OP' && peek().value === '^') {
            consume();
            const exp = parsePower(); // Right-associative
            base = Math.pow(base, exp);
        }
        return base;
    }

    function parseUnary() {
        if (peek() && peek().type === 'OP' && (peek().value === '+' || peek().value === '-')) {
            const op = consume().value;
            const val = parseUnary();
            return op === '-' ? -val : val;
        }
        return parsePrimary();
    }

    function parsePrimary() {
        const tok = peek();
        if (!tok) {
            throw new Error('Unexpected end of expression');
        }

        if (tok.type === 'NUMBER') {
            consume();
            return tok.value;
        }

        if (tok.type === 'OP' && tok.value === '(') {
            consume();
            const val = parseExpression();
            if (!peek() || peek().value !== ')') {
                throw new Error('Missing closing parenthesis ")"');
            }
            consume();
            return val;
        }

        throw new Error(`Unexpected token "${tok.value}"`);
    }

    const result = parseExpression();
    if (pos < tokens.length) {
        throw new Error(`Unexpected token "${tokens[pos].value}"`);
    }
    if (!Number.isFinite(result)) {
        throw new Error('Result is not a finite number');
    }
    return result;
}

function roundClean(num, decimals = 4) {
    const factor = Math.pow(10, decimals);
    const rounded = Math.round((num + Number.EPSILON) * factor) / factor;
    return Object.is(rounded, -0) ? 0 : rounded;
}

function formatNumber(num, maxDecimals = 2) {
    const rounded = roundClean(num, maxDecimals);
    return rounded.toLocaleString('en-US', {
        minimumFractionDigits: 0,
        maximumFractionDigits: maxDecimals
    });
}

function evaluateSingle(rawExpr) {
    const normalized = normalizeExpression(rawExpr);
    if (!normalized) {
        throw new Error('Empty expression');
    }
    const tokens = tokenize(normalized);
    if (tokens.length === 0) {
        throw new Error('No expression to calculate');
    }
    const rawValue = parseTokens(tokens);
    return {
        normalized,
        value: roundClean(rawValue, 4),
        rounded2: roundClean(rawValue, 2),
        formatted: formatNumber(rawValue, 2),
        formattedExact: formatNumber(rawValue, 4)
    };
}

/**
 * Evaluate a user /calc input.
 * Supports:
 *  - Single expressions: "55648 + 55645", "100000 / 3.82 + 100"
 *  - Chaining on previous answer: "+ 100", "* 3.82", "/ 3.82", "ans + 100"
 *  - Multi-line lists of signed numbers / expressions (each line summed)
 *  - Expressions containing "=" chains (e.g. "100000 / 3.82 = 26,178 + 100")
 */
function calculateInput(rawInput, previousResult = null) {
    let input = String(rawInput || '').trim();
    if (!input) {
        throw new Error('Please provide a math expression, e.g. `/calc 55648 + 55645`');
    }

    // Substitute "ans" with previous result if available
    if (/\bans\b/i.test(input)) {
        if (previousResult === null || previousResult === undefined) {
            throw new Error('No previous calculation in this chat yet to use with `ans`.');
        }
        input = input.replace(/\bans\b/gi, `(${previousResult})`);
    }

    // Handle multi-line calculations (e.g. a column of +5000 / -1200 / expressions)
    const lines = input
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

    if (lines.length > 1) {
        let total = 0;
        const breakdown = [];
        for (const line of lines) {
            // Strip optional trailing text notes after a number/expression? Keep pure math lines
            const cleanedLine = line.includes('=') ? line.split('=')[0].trim() : line;
            const res = evaluateSingle(cleanedLine);
            total = roundClean(total + res.value, 4);
            breakdown.push({ expr: cleanedLine, value: res.value, formatted: res.formatted });
        }
        return {
            mode: 'multiline',
            expression: lines.join(' '),
            value: total,
            rounded2: roundClean(total, 2),
            formatted: formatNumber(total, 2),
            breakdown
        };
    }

    // Handle chained follow-up on previous result: e.g. "/calc + 100", "/calc * 3.82", "/calc / 2"
    if (previousResult !== null && previousResult !== undefined) {
        const startsWithBinaryOp = /^([\*\/\+])\s*\S/.test(input);
        // Also treat "- 100" (space after minus, single term) as subtract from previous result
        const startsWithSpacedMinus = /^-\s+\d[\d,\.]*$/.test(input);
        if (startsWithBinaryOp || startsWithSpacedMinus) {
            const chainedExpr = `${previousResult} ${input}`;
            const res = evaluateSingle(chainedExpr);
            return {
                mode: 'chained',
                expression: `${formatNumber(previousResult, 2)} ${input}`,
                value: res.value,
                rounded2: res.rounded2,
                formatted: res.formatted
            };
        }
    }

    // Handle expressions containing "=" (e.g. "100000 / 3.82 = 26,178 + 100 = 26278")
    if (input.includes('=')) {
        const segments = input
            .split('=')
            .map((s) => s.trim())
            .filter(Boolean);

        const steps = [];
        let lastVal = null;
        for (let i = 0; i < segments.length; i++) {
            const seg = segments[i];
            // Skip a trailing plain claimed answer if we already evaluated the previous expression
            const isPlainNumber = /^[\+\-]?\s*[\d,]+(?:\.\d+)?$/.test(seg);
            if (i > 0 && isPlainNumber) {
                const claimed = Number(seg.replace(/,/g, '').replace(/\s+/g, ''));
                if (steps.length > 0) {
                    steps[steps.length - 1].claimed = claimed;
                }
                continue;
            }
            const res = evaluateSingle(seg);
            lastVal = res.value;
            steps.push({ expr: seg, value: res.value, formatted: res.formatted });
        }

        if (steps.length > 0 && lastVal !== null) {
            return {
                mode: 'steps',
                expression: input,
                value: lastVal,
                rounded2: roundClean(lastVal, 2),
                formatted: formatNumber(lastVal, 2),
                steps
            };
        }
    }

    const res = evaluateSingle(input);
    return {
        mode: 'single',
        expression: input,
        value: res.value,
        rounded2: res.rounded2,
        formatted: res.formatted
    };
}

module.exports = {
    calculateInput,
    evaluateSingle,
    formatNumber,
    roundClean
};
