// Keeps one program open and decompiles functions on request.
// stdin : {"id":1,"rvas":["0x1000"],"force":false}, one JSON object per line; end of input stops the script.
// stdout: lines starting with "@@REA " followed by one JSON object: {"ready":true}, one per function, then {"id":1,"done":true}.
import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import ghidra.app.cmd.disassemble.DisassembleCommand;
import ghidra.app.cmd.function.CreateFunctionCmd;
import ghidra.app.decompiler.ClangLine;
import ghidra.app.decompiler.ClangToken;
import ghidra.app.decompiler.DecompInterface;
import ghidra.app.decompiler.DecompileResults;
import ghidra.app.decompiler.component.DecompilerUtils;
import ghidra.app.script.GhidraScript;
import ghidra.program.model.address.Address;
import ghidra.program.model.address.AddressSet;
import ghidra.program.model.listing.FlowOverride;
import ghidra.program.model.listing.Function;
import ghidra.program.model.listing.FunctionManager;
import ghidra.program.model.listing.Instruction;
import ghidra.program.model.listing.InstructionIterator;
import ghidra.program.model.listing.Listing;
import ghidra.program.model.symbol.FlowType;
import ghidra.program.model.symbol.SourceType;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;

public class ReaPersistentServer extends GhidraScript {
    private static final String STUB = "REA_STUB";
    private final Gson gson = new Gson();
    private PrintStream out;

    private void send(JsonObject message) {
        // The leading newline separates us from log text that has no line end of its own.
        out.print("\n@@REA " + gson.toJson(message) + "\n");
        out.flush();
    }

    @Override
    public void run() throws Exception {
        long oversized = Long.parseLong(getScriptArgs()[0]);
        int timeoutSecs = Integer.parseInt(getScriptArgs()[1]);
        out = new PrintStream(System.out, false, StandardCharsets.UTF_8);
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        DecompInterface ifc = new DecompInterface();
        ifc.openProgram(currentProgram);
        try {
            JsonObject ready = new JsonObject();
            ready.addProperty("ready", true);
            send(ready);
            for (String line = in.readLine(); line != null; line = in.readLine()) {
                if (line.isBlank()) continue;
                JsonObject request = gson.fromJson(line, JsonObject.class);
                boolean force = request.has("force") && request.get("force").getAsBoolean();
                for (JsonElement rva : request.getAsJsonArray("rvas")) {
                    JsonObject item = new JsonObject();
                    item.add("id", request.get("id"));
                    item.add("rva", rva);
                    try {
                        decompile(ifc, rva.getAsString(), force ? Long.MAX_VALUE : oversized, timeoutSecs, item);
                    } catch (Exception ex) {
                        fail(item, "exception", ex.toString());
                    }
                    send(item);
                }
                JsonObject done = new JsonObject();
                done.add("id", request.get("id"));
                done.addProperty("done", true);
                send(done);
            }
        } finally {
            ifc.dispose();
        }
    }

    private static void fail(JsonObject item, String code, String message) {
        item.addProperty("status", "error");
        item.addProperty("errorCode", code);
        item.addProperty("errorMessage", message);
    }

    private void decompile(DecompInterface ifc, String rva, long maxBytes, int timeoutSecs, JsonObject item) throws Exception {
        Address addr = currentProgram.getImageBase().add(Long.parseUnsignedLong(rva.substring(2), 16));
        Function fn = getFunctionAt(addr);
        if (fn != null && STUB.equals(fn.getComment())) {
            currentProgram.getFunctionManager().removeFunction(addr);
            fn = null;
        }
        if (fn == null) {
            DisassembleCommand dis = new DisassembleCommand(addr, new AddressSet(addr, addr.add(0x10000)), true);
            dis.enableCodeAnalysis(false);
            dis.applyTo(currentProgram, monitor);
            new CreateFunctionCmd(addr).applyTo(currentProgram, monitor);
            fn = getFunctionAt(addr);
        }
        if (fn == null) {
            fail(item, "no_function", "Fonksiyon sınırı oluşturulamadı");
            return;
        }
        long size = fn.getBody().getNumAddresses();
        if (size > maxBytes) {
            item.addProperty("status", "deferred");
            item.addProperty("byteSize", size);
            return;
        }
        prepareFunction(fn);
        DecompileResults res = ifc.decompileFunction(fn, timeoutSecs, monitor);
        if (res != null && res.decompileCompleted() && res.getDecompiledFunction() != null) {
            item.addProperty("status", "ok");
            item.addProperty("imageBaseHex", Long.toHexString(currentProgram.getImageBase().getOffset()));
            item.addProperty("body", String.valueOf(fn.getBody()));
            String rawC = res.getDecompiledFunction().getC().strip();
            item.addProperty("rawC", rawC);
            item.add("lineMap", lineMap(res, rawC));
        } else {
            boolean timedOut = res != null && res.isTimedOut();
            fail(item, timedOut ? "timeout" : "decompile_error", res == null ? "bilinmiyor" : String.valueOf(res.getErrorMessage()));
        }
    }

    /** [line in rawC (0-based), lowest RVA, highest RVA] for every C line that has machine code behind it. */
    private JsonArray lineMap(DecompileResults res, String rawC) {
        JsonArray map = new JsonArray();
        if (res.getCCodeMarkup() == null) return map;
        long base = currentProgram.getImageBase().getOffset();
        String[] text = rawC.split("\n");
        int at = 0;
        for (ClangLine line : DecompilerUtils.toLines(res.getCCodeMarkup())) {
            StringBuilder joined = new StringBuilder();
            Address min = null;
            Address max = null;
            for (ClangToken token : line.getAllTokens()) {
                joined.append(token.getText());
                Address lo = token.getMinAddress();
                Address hi = token.getMaxAddress();
                if (lo != null && lo.isMemoryAddress() && (min == null || lo.compareTo(min) < 0)) min = lo;
                if (hi != null && hi.isMemoryAddress() && (max == null || hi.compareTo(max) > 0)) max = hi;
            }
            String wanted = joined.toString().replaceAll("\\s+", "");
            if (wanted.isEmpty()) continue;
            int found = at;
            while (found < text.length && !text[found].replaceAll("\\s+", "").equals(wanted)) found++;
            if (found == text.length) continue;
            at = found + 1;
            if (min == null || max == null) continue;
            JsonArray row = new JsonArray();
            row.add(found);
            row.add(min.getOffset() - base);
            row.add(max.getOffset() - base);
            map.add(row);
        }
        return map;
    }

    /** Turns jumps out of the body into calls and gives every call target a stub function. */
    private void prepareFunction(Function fn) {
        Listing listing = currentProgram.getListing();
        FunctionManager fm = currentProgram.getFunctionManager();
        for (int pass = 0; pass < 2; pass++) {
            InstructionIterator it = listing.getInstructions(fn.getBody(), true);
            while (it.hasNext()) {
                Instruction ins = it.next();
                FlowType ft = ins.getFlowType();
                boolean jump = ft.isJump() && !ft.isConditional();
                if (!(ft.isCall() || jump) || ins.getReferencesFrom().length == 0) continue;
                Address to = ins.getReferencesFrom()[0].getToAddress();
                if (to == null || !to.isMemoryAddress() || fn.getBody().contains(to)) continue;
                if (jump && !ins.getAddress().equals(fn.getEntryPoint())) {
                    try {
                        ins.setFlowOverride(FlowOverride.CALL_RETURN);
                    } catch (Exception ignored) {
                        // The jump stays a jump; the C output is only less tidy.
                    }
                }
                if (fm.getFunctionAt(to) != null) continue;
                if (listing.getInstructionAt(to) == null) {
                    DisassembleCommand d = new DisassembleCommand(to, new AddressSet(to, to), false);
                    d.enableCodeAnalysis(false);
                    d.applyTo(currentProgram, monitor);
                }
                Instruction ti = listing.getInstructionAt(to);
                Address end = (ti != null) ? ti.getMaxAddress() : to;
                try {
                    Function tf = fm.createFunction(null, to, new AddressSet(to, end), SourceType.ANALYSIS);
                    if (tf != null) {
                        tf.setNoReturn(false);
                        tf.setComment(STUB);
                    }
                } catch (Exception ignored) {
                    // The target overlaps another function; the call keeps its raw address.
                }
            }
        }
    }
}
