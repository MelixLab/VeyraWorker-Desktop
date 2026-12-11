package app.meow.viewer;

import org.json.*;
import org.junit.Test;
import static org.junit.Assert.*;
import java.util.Arrays;

public class ChatProtocolTest {
    // host/cloud-providers.mjs: fetchCloudModels (unwrapped and wrapped /agent/me).
    @Test public void eligibleModels() throws JSONException {
        JSONObject direct=new JSONObject("{models:[{modelId:'a'},{id:'disabled',enabled:false},{modelId:null,model_id:'b'},{id:'offline',ok:false},{id:'embed',kind:'embedding'},{id:'a'},null]}");
        for(JSONObject r:new JSONObject[]{direct,new JSONObject().put("data",direct)})assertEquals(Arrays.asList("a","b"),ChatProtocol.modelIds(r));
        assertEquals("/api/v1/agent/me",ChatProtocol.MODELS);
    }
    // src/agent/provider.ts: completionUrl and role/content history; mobile requests a single JSON completion, not SSE.
    @Test public void secondTurnDoesNotMutateConfirmedHistory() throws JSONException {
        JSONArray confirmed=new JSONArray("[{role:'user',content:'first'},{role:'assistant',content:'answer'}]");
        JSONObject wire=ChatProtocol.payload("m",ChatProtocol.turn(confirmed,"next\n问题"));
        JSONObject expected=new JSONObject("{model:'m',stream:false,messages:[{role:'user',content:'first'},{role:'assistant',content:'answer'},{role:'user',content:'next\\n问题'}]}");
        assertEquals(3,wire.length());assertEquals("m",wire.getString("model"));assertEquals(false,wire.get("stream"));
        JSONArray actual=wire.getJSONArray("messages");assertEquals(3,actual.length());
        for(int i=0;i<3;i++)for(String k:new String[]{"role","content"})assertEquals(expected.getJSONArray("messages").getJSONObject(i).get(k),actual.getJSONObject(i).get(k));
        assertEquals(2,confirmed.length());assertEquals("/v1/chat/completions",ChatProtocol.COMPLETIONS);
    }
    private JSONObject result(Object content) throws JSONException {return new JSONObject().put("choices",new JSONArray().put(new JSONObject().put("message",new JSONObject().put("role","assistant").put("content",content))));}
    @Test public void textReplies() throws JSONException {assertEquals(" hello\n",ChatProtocol.reply(result(" hello\n")));assertEquals("ab",ChatProtocol.reply(result(new JSONArray("[{type:'text',text:'a'},{type:'image'},{type:'text',text:'b'}]"))));}
    @Test public void invalidReplyNeverBecomesAnAssistantTurn() throws JSONException {for(JSONObject bad:new JSONObject[]{result(JSONObject.NULL),result(" "),result(42),new JSONObject("{choices:[]}"),new JSONObject("{choices:[{delta:{content:'partial'}}]}")})assertThrows(JSONException.class,()->ChatProtocol.reply(bad));}
    // src/agent/provider.ts sends stream:true; the phone now paints the same deltas.
    @Test public void streamPayloadAsksForSse() throws JSONException {
        JSONArray turns=new JSONArray("[{role:'user',content:'hi'}]");
        JSONObject wire=ChatProtocol.streamPayload("m",turns);
        assertEquals(3,wire.length());assertEquals(true,wire.get("stream"));
        assertEquals("hi",wire.getJSONArray("messages").getJSONObject(0).getString("content"));
        assertEquals(1,turns.length());
    }
    @Test public void deltaReadsTextAndIgnoresFraming() throws JSONException {
        assertEquals("你",ChatProtocol.delta("{choices:[{delta:{content:'你'}}]}"));
        assertEquals("ab",ChatProtocol.delta("{choices:[{delta:{content:[{type:'text',text:'a'},{type:'image'},{type:'text',text:'b'}]}}]}"));
        // keep-alive, role-only opener, usage-only tail and the terminator all carry no text
        for(String silent:new String[]{""," ","[DONE]","{choices:[{delta:{role:'assistant'}}]}","{choices:[]}","{choices:[{delta:{content:null}}]}","{usage:{total_tokens:3}}"})
            assertNull(ChatProtocol.delta(silent));
        assertNull(ChatProtocol.delta(null));
    }
    @Test public void streamErrorsAndGarbageNeverBecomeText() throws JSONException {
        for(String bad:new String[]{"{error:{message:'x'}}","not json"})
            assertThrows(JSONException.class,()->ChatProtocol.delta(bad));
        // A non-text content part is skipped rather than stringified into the transcript.
        assertNull(ChatProtocol.delta("{choices:[{delta:{content:42}}]}"));
    }
}
