
        return results;
    } catch (e) {
        return [{ name: "EXEC_ERROR", pass: false, details: e.stack || e.message }];
    }
})()


