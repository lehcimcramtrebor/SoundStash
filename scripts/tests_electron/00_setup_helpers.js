(async () => {
    try {
        const results = [];
        function assert(name, condition, details = "") {
            results.push({ name, pass: Boolean(condition), details });
        }

